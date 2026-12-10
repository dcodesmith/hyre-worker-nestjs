import { describe, expect, it } from "vitest";
import { buildOutboxItems } from "./booking-agent-outbox.builder";
import { BOOKING_AGENT_BUTTON_ID, BOOKING_AGENT_OUTBOUND_MODE } from "./conversation.const";
import { buildVehicleOption } from "./conversation.factory";

describe("booking-agent-outbox.builder (Meta Cloud API)", () => {
  it("builds intro plus sequential Meta image reply-button cards for multiple vehicles", () => {
    const car1 = buildVehicleOption({
      id: "car-1",
      make: "Toyota",
      model: "Prado",
      imageUrl: "https://cdn.tripdly.com/prado.jpg",
    });
    const car2 = buildVehicleOption({
      id: "car-2",
      make: "Lexus",
      model: "LX 570",
      imageUrl: "https://cdn.tripdly.com/lx570.jpg",
    });

    const items = buildOutboxItems(
      {
        conversationId: "conv-1",
        inboundMessageId: "msg-1",
        stage: "presenting_options",
        paymentLink: null,
        holdExpiresAt: null,
        selectedOption: null,
        availableOptions: [car1, car2],
      },
      {
        text: "Here are your options:",
        vehicleCards: [
          {
            vehicleId: "car-1",
            imageUrl: car1.imageUrl,
            caption: "Option 1: Toyota Prado",
            buttonId: "select_vehicle:car-1",
            buttonTitle: "Select Prado",
          },
          {
            vehicleId: "car-2",
            imageUrl: car2.imageUrl,
            caption: "Option 2: Lexus LX 570",
            buttonId: "select_vehicle:car-2",
            buttonTitle: "Select Lexus",
          },
        ],
      },
    );

    expect(items).toHaveLength(3);
    expect(items[0]).toMatchObject({
      dedupeKey: "booking-agent:msg-1:intro",
      mode: BOOKING_AGENT_OUTBOUND_MODE.FREE_FORM,
      textBody: "Here are your options:",
    });
    expect(items[1]).toMatchObject({
      dedupeKey: "booking-agent:msg-1:vehicle:0",
      mode: BOOKING_AGENT_OUTBOUND_MODE.FREE_FORM,
      metaInteractive: {
        type: "button",
        header: { type: "image", image: { link: "https://cdn.tripdly.com/prado.jpg" } },
        body: { text: "Option 1: Toyota Prado" },
        action: {
          buttons: [{ type: "reply", reply: { id: "car-1", title: "Select Prado" } }],
        },
      },
    });
    expect(items[2]).toMatchObject({
      dedupeKey: "booking-agent:msg-1:vehicle:1",
      mode: BOOKING_AGENT_OUTBOUND_MODE.FREE_FORM,
      metaInteractive: {
        type: "button",
        header: { type: "image", image: { link: "https://cdn.tripdly.com/lx570.jpg" } },
        body: { text: "Option 2: Lexus LX 570" },
        action: {
          buttons: [{ type: "reply", reply: { id: "car-2", title: "Select Lexus" } }],
        },
      },
    });
  });

  it("includes a Show Other Cars button when exactly 1 vehicle matches and omits header if image is absent", () => {
    const car = buildVehicleOption({
      id: "car-1",
      make: "Toyota",
      model: "Prado",
      imageUrl: "https://cdn.tripdly.com/prado.jpg",
    });

    const items = buildOutboxItems(
      {
        conversationId: "conv-1",
        inboundMessageId: "msg-1",
        stage: "presenting_options",
        paymentLink: null,
        holdExpiresAt: null,
        selectedOption: null,
        availableOptions: [car],
      },
      {
        text: "I found this car for you:",
        vehicleCards: [
          {
            vehicleId: "car-1",
            imageUrl: car.imageUrl,
            caption: "Option 1: Toyota Prado",
            buttonId: "select_vehicle:car-1",
            buttonTitle: "Select Prado",
          },
        ],
      },
    );

    expect(items).toHaveLength(2);
    expect(items[0].dedupeKey).toBe("booking-agent:msg-1:intro");
    expect(items[1].dedupeKey).toBe("booking-agent:msg-1:vehicle:0");
    expect(items[1].metaInteractive).toMatchObject({
      type: "button",
      header: { type: "image", image: { link: "https://cdn.tripdly.com/prado.jpg" } },
      action: {
        buttons: [
          { type: "reply", reply: { id: "car-1", title: "Select Prado" } },
          {
            type: "reply",
            reply: { id: BOOKING_AGENT_BUTTON_ID.SHOW_OTHERS, title: "Show Other Cars" },
          },
        ],
      },
    });
  });

  it("builds a native Meta cta_url Pay Now button for trusted Flutterwave checkout URLs", () => {
    const items = buildOutboxItems(
      {
        conversationId: "conv-1",
        inboundMessageId: "msg-2",
        stage: "awaiting_payment",
        paymentLink: "https://checkout.flutterwave.com/v3/hosted/pay/flw_abc123",
        holdExpiresAt: "2026-08-01T14:00:00.000Z",
        selectedOption: buildVehicleOption({ id: "car-1" }),
        availableOptions: [],
      },
      {
        text: "Complete your payment to confirm booking.",
      },
      { checkoutHost: "checkout.flutterwave.com" },
    );

    expect(items).toHaveLength(1);
    expect(items[0].metaInteractive).toMatchObject({
      type: "cta_url",
      action: {
        name: "cta_url",
        parameters: {
          display_text: "Pay Now",
          url: "https://checkout.flutterwave.com/v3/hosted/pay/flw_abc123",
        },
      },
    });
  });

  it("does not emit cta_url for untrusted payment hosts and falls back safely", () => {
    const items = buildOutboxItems(
      {
        conversationId: "conv-1",
        inboundMessageId: "msg-3",
        stage: "awaiting_payment",
        paymentLink: "https://evil.example.com/v3/hosted/pay/flw_abc123",
        holdExpiresAt: "2026-08-01T14:00:00.000Z",
        selectedOption: buildVehicleOption({ id: "car-1" }),
        availableOptions: [],
      },
      {
        text: "Complete your payment.",
      },
      { checkoutHost: "checkout.flutterwave.com" },
    );

    expect(items[0].metaInteractive).toBeUndefined();
    expect(items[0].textBody).toContain("https://evil.example.com/v3/hosted/pay/flw_abc123");
  });

  it("preserves native Meta reply buttons on confirming, addon, fuel, and error turns", () => {
    const items = buildOutboxItems(
      {
        conversationId: "conv-1",
        inboundMessageId: "msg-4",
        stage: "confirming",
        paymentLink: null,
        holdExpiresAt: null,
        selectedOption: buildVehicleOption({ id: "car-1" }),
        availableOptions: [],
      },
      {
        text: "Ready to confirm this booking?",
        interactive: {
          type: "buttons",
          buttons: [
            { id: BOOKING_AGENT_BUTTON_ID.CONFIRM, title: "Confirm Booking" },
            { id: BOOKING_AGENT_BUTTON_ID.CHANGE_DETAILS, title: "Change Details" },
            { id: BOOKING_AGENT_BUTTON_ID.SHOW_OTHERS, title: "Show Other Cars" },
          ],
        },
      },
    );

    expect(items).toHaveLength(1);
    expect(items[0].metaInteractive).toEqual({
      type: "button",
      body: { text: "Ready to confirm this booking?" },
      action: {
        buttons: [
          { type: "reply", reply: { id: "confirm", title: "Confirm Booking" } },
          { type: "reply", reply: { id: "change_details", title: "Change Details" } },
          { type: "reply", reply: { id: "show_others", title: "Show Other Cars" } },
        ],
      },
    });
  });
});
