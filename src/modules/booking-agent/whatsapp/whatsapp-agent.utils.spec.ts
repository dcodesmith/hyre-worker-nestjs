import { WhatsAppMessageKind } from "@prisma/client";
import { describe, expect, it } from "vitest";
import {
  buildMetaInboundDedupeKey,
  extractMetaWebhookEvents,
  normalizeMetaWhatsAppPhone,
  parseInteractiveReply,
} from "./whatsapp-agent.utils";

describe("whatsapp-agent.utils (Meta Cloud API)", () => {
  it("normalizes Meta wa_id phone numbers to E.164 and rejects invalid inputs", () => {
    expect(normalizeMetaWhatsAppPhone("2348012345678")).toBe("+2348012345678");
    expect(normalizeMetaWhatsAppPhone("+234 801 234 5678")).toBe("+2348012345678");
    expect(normalizeMetaWhatsAppPhone("12345")).toBeNull();
    expect(normalizeMetaWhatsAppPhone(undefined)).toBeNull();
  });

  it("builds deterministic dedupe keys from Meta wamid or payload hash", () => {
    expect(buildMetaInboundDedupeKey({ id: "wamid.123" })).toBe("meta:inbound:id:wamid.123");
    const hashKey = buildMetaInboundDedupeKey({ from: "2348012345678", type: "text" });
    expect(hashKey).toMatch(/^meta:inbound:hash:[a-f0-9]{64}$/);
  });

  it("extracts text, voice note, GPS location pin, interactive replies, and statuses", () => {
    const { messages, statuses } = extractMetaWebhookEvents({
      object: "whatsapp_business_account",
      entry: [
        {
          id: "waba-1",
          changes: [
            {
              field: "messages",
              value: {
                contacts: [{ wa_id: "2348012345678", profile: { name: "Ada" } }],
                messages: [
                  {
                    id: "wamid.text",
                    from: "2348012345678",
                    type: "text",
                    text: { body: "Book a black Prado tomorrow" },
                  },
                  {
                    id: "wamid.audio",
                    from: "2348012345678",
                    type: "audio",
                    audio: { id: "media_audio_123", mime_type: "audio/ogg; codecs=opus" },
                  },
                  {
                    id: "wamid.loc",
                    from: "2348012345678",
                    type: "location",
                    location: {
                      latitude: 6.4281,
                      longitude: 3.4219,
                      name: "Eko Hotel",
                      address: "Victoria Island, Lagos",
                    },
                  },
                  {
                    id: "wamid.btn",
                    from: "2348012345678",
                    type: "interactive",
                    interactive: {
                      type: "button_reply",
                      button_reply: { id: "confirm", title: "Confirm Booking" },
                    },
                  },
                  {
                    id: "wamid.carousel",
                    from: "2348012345678",
                    type: "button",
                    button: { payload: "car-42", text: "Select" },
                  },
                ],
                statuses: [{ id: "wamid.out.1", status: "delivered", timestamp: "1760000000" }],
              },
            },
          ],
        },
      ],
    });

    expect(statuses).toHaveLength(1);
    expect(statuses[0].id).toBe("wamid.out.1");
    expect(messages).toHaveLength(5);

    expect(messages[0]).toMatchObject({
      phoneE164: "+2348012345678",
      profileName: "Ada",
      kind: WhatsAppMessageKind.TEXT,
      body: "Book a black Prado tomorrow",
    });
    expect(messages[1]).toMatchObject({
      kind: WhatsAppMessageKind.AUDIO,
      mediaId: "media_audio_123",
      mediaContentType: "audio/ogg; codecs=opus",
    });
    expect(messages[2]).toMatchObject({
      kind: WhatsAppMessageKind.LOCATION,
      body: "Eko Hotel, Victoria Island, Lagos",
    });
    expect(messages[3]).toMatchObject({
      kind: WhatsAppMessageKind.TEXT,
      interactive: { type: "button", buttonId: "confirm", title: "Confirm Booking" },
    });
    expect(messages[4]).toMatchObject({
      kind: WhatsAppMessageKind.TEXT,
      interactive: { type: "button", buttonId: "car-42", title: "Select" },
    });
  });

  it("parses interactive button, list, and quick-reply payloads", () => {
    expect(
      parseInteractiveReply({
        interactive: {
          type: "list_reply",
          list_reply: { id: "car-9", title: "Toyota Prado" },
        },
      }),
    ).toEqual({ type: "list_reply", listRowId: "car-9", title: "Toyota Prado" });

    expect(parseInteractiveReply({ text: { body: "plain" } })).toBeNull();
  });
});
