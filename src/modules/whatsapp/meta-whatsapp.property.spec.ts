import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { maskPhone } from "../../shared/helper";
import type { MetaWebhookPayload } from "../booking-agent/booking-agent.interface";
import { buildOutboxItems } from "../booking-agent/conversation/booking-agent-outbox.builder";
import { buildVehicleOption } from "../booking-agent/conversation/conversation.factory";
import {
  buildMetaInboundDedupeKey,
  extractMetaWebhookEvents,
  normalizeMetaWhatsAppPhone,
  parseInteractiveReply,
} from "../booking-agent/whatsapp/whatsapp-agent.utils";
import { toOrderedBodyParameters } from "../notification/whatsapp.service";
import {
  isAllowedMetaMediaUrl,
  normalizeMetaRecipientPhone,
  sanitizeMetaTemplateParameter,
} from "./meta-whatsapp.client";
import { META_TEMPLATE_PARAMETER_MAX_CHARS } from "./whatsapp.const";
import { MetaWhatsAppApiError } from "./whatsapp.error";
import type { MetaInteractiveMessagePayload } from "./whatsapp.interface";

/**
 * Validates that every outbound Meta Cloud API interactive payload obeys Meta's
 * documented hard schema limits (preventing HTTP 400 #131009 rejections in production).
 */
function assertValidMetaInteractiveContract(
  payload: MetaInteractiveMessagePayload,
  trustedCheckoutHost?: string,
): void {
  expect(payload.body.text.length).toBeGreaterThan(0);
  expect(payload.body.text.length).toBeLessThanOrEqual(1024);

  if (payload.type !== "carousel" && payload.footer) {
    expect(payload.footer.text.length).toBeLessThanOrEqual(60);
  }

  if (payload.type === "button") {
    expect(payload.action.buttons.length).toBeGreaterThanOrEqual(1);
    expect(payload.action.buttons.length).toBeLessThanOrEqual(3);
    const seenIds = new Set<string>();
    const seenTitles = new Set<string>();
    for (const button of payload.action.buttons) {
      expect(button.type).toBe("reply");
      expect(button.reply.id.length).toBeGreaterThan(0);
      expect(button.reply.title.length).toBeGreaterThan(0);
      expect(button.reply.title.length).toBeLessThanOrEqual(20);
      expect(seenIds.has(button.reply.id)).toBe(false);
      expect(seenTitles.has(button.reply.title.toLowerCase())).toBe(false);
      seenIds.add(button.reply.id);
      seenTitles.add(button.reply.title.toLowerCase());
    }
    if (payload.header) {
      expect(payload.header.type).toBe("image");
      expect(new URL(payload.header.image.link).protocol).toBe("https:");
    }
    return;
  }

  if (payload.type === "list") {
    expect(payload.action.button.length).toBeGreaterThan(0);
    expect(payload.action.button.length).toBeLessThanOrEqual(20);
    expect(payload.action.sections.length).toBeGreaterThanOrEqual(1);
    expect(payload.action.sections.length).toBeLessThanOrEqual(10);
    let totalRows = 0;
    const seenRowIds = new Set<string>();
    for (const section of payload.action.sections) {
      if (section.title !== undefined) {
        expect(section.title.length).toBeGreaterThan(0);
        expect(section.title.length).toBeLessThanOrEqual(24);
      }
      expect(section.rows.length).toBeGreaterThan(0);
      for (const row of section.rows) {
        totalRows += 1;
        expect(row.id.length).toBeGreaterThan(0);
        expect(seenRowIds.has(row.id)).toBe(false);
        seenRowIds.add(row.id);
        expect(row.title.length).toBeGreaterThan(0);
        expect(row.title.length).toBeLessThanOrEqual(24);
        if (row.description !== undefined) {
          expect(row.description.length).toBeGreaterThan(0);
          expect(row.description.length).toBeLessThanOrEqual(72);
        }
      }
    }
    expect(totalRows).toBeGreaterThanOrEqual(1);
    expect(totalRows).toBeLessThanOrEqual(10);
    return;
  }

  if (payload.type === "carousel") {
    expect("footer" in payload).toBe(false);
    expect(payload.action.cards.length).toBeGreaterThanOrEqual(2);
    expect(payload.action.cards.length).toBeLessThanOrEqual(10);
    const expectedButtonCount = payload.action.cards[0]?.action.buttons.length ?? 0;
    expect(expectedButtonCount).toBeGreaterThanOrEqual(1);
    expect(expectedButtonCount).toBeLessThanOrEqual(2);
    const seenCarouselButtonIds = new Set<string>();
    payload.action.cards.forEach((card, index) => {
      expect(card.card_index).toBe(index);
      expect(card.header.type).toBe("image");
      expect(new URL(card.header.image.link).protocol).toBe("https:");
      expect(card.body.text.length).toBeGreaterThan(0);
      expect(card.body.text.length).toBeLessThanOrEqual(160);
      expect(card.action.buttons).toHaveLength(expectedButtonCount);
      const seenCardTitles = new Set<string>();
      for (const button of card.action.buttons) {
        expect(button.type).toBe("quick_reply");
        expect(button.quick_reply.id.length).toBeGreaterThan(0);
        expect(button.quick_reply.id.length).toBeLessThanOrEqual(256);
        expect(seenCarouselButtonIds.has(button.quick_reply.id)).toBe(false);
        seenCarouselButtonIds.add(button.quick_reply.id);
        expect(button.quick_reply.title.length).toBeGreaterThan(0);
        expect(button.quick_reply.title.length).toBeLessThanOrEqual(20);
        expect(seenCardTitles.has(button.quick_reply.title.toLowerCase())).toBe(false);
        seenCardTitles.add(button.quick_reply.title.toLowerCase());
      }
    });
    return;
  }

  expect(payload.type).toBe("cta_url");
  expect(payload.action.name).toBe("cta_url");
  expect(payload.action.parameters.display_text.length).toBeLessThanOrEqual(20);
  const parsed = new URL(payload.action.parameters.url);
  expect(parsed.protocol).toBe("https:");
  expect(parsed.port).toBe("");
  expect(parsed.username).toBe("");
  expect(parsed.password).toBe("");
  expect(parsed.search).toBe("");
  expect(parsed.hash).toBe("");
  if (trustedCheckoutHost) {
    expect(parsed.hostname).toBe(trustedCheckoutHost);
  }
}

describe("Meta WhatsApp property, fuzz, and contract tests", () => {
  it("normalizeMetaRecipientPhone always returns 7-15 digits or throws a non-retryable 400 error", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 60 }), (rawPhone) => {
        const expectedDigits = rawPhone.replaceAll(/\D/g, "");
        if (expectedDigits.length >= 7 && expectedDigits.length <= 15) {
          expect(normalizeMetaRecipientPhone(rawPhone)).toBe(expectedDigits);
          return;
        }
        try {
          normalizeMetaRecipientPhone(rawPhone);
          throw new Error("Expected normalizeMetaRecipientPhone to throw");
        } catch (error) {
          expect(error).toBeInstanceOf(MetaWhatsAppApiError);
          expect((error as MetaWhatsAppApiError).retryable).toBe(false);
          expect((error as MetaWhatsAppApiError).status).toBe(400);
        }
      }),
      { numRuns: 300 },
    );
  });

  it("sanitizeMetaTemplateParameter always obeys Meta parameter constraints and length cap", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.string({ maxLength: 1500 }),
          fc.integer(),
          fc.constant(null),
          fc.constant(undefined),
        ),
        (input) => {
          const sanitized = sanitizeMetaTemplateParameter(input);
          expect(sanitized.length).toBeGreaterThan(0);
          expect(sanitized.length).toBeLessThanOrEqual(META_TEMPLATE_PARAMETER_MAX_CHARS);
          expect(sanitized).not.toMatch(/[\r\n\t]/);
          expect(sanitized).not.toMatch(/ {5,}/);
          expect(sanitized).toBe(sanitized.trim());
        },
      ),
      { numRuns: 300 },
    );
  });

  it("toOrderedBodyParameters enforces exact contiguous 1..N keys and rejects gaps or extras", () => {
    fc.assert(
      fc.property(
        fc.array(fc.string({ minLength: 1, maxLength: 40 }), { minLength: 1, maxLength: 12 }),
        (values) => {
          const variables: Record<string, string | number> = {};
          values.forEach((value, idx) => {
            variables[String(idx + 1)] = value;
          });

          expect(toOrderedBodyParameters(variables, values.length, "test_template")).toEqual(
            values,
          );

          const missingOne = { ...variables };
          delete missingOne[String(values.length)];
          expect(() => toOrderedBodyParameters(missingOne, values.length, "test_template")).toThrow(
            MetaWhatsAppApiError,
          );

          const withExtra = { ...variables, [String(values.length + 1)]: "unexpected" };
          expect(() => toOrderedBodyParameters(withExtra, values.length, "test_template")).toThrow(
            MetaWhatsAppApiError,
          );
        },
      ),
      { numRuns: 200 },
    );
  });

  it("maskPhone never exposes more than the last 4 digits of any phone string", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 40 }), (rawPhone) => {
        const digits = rawPhone.replaceAll(/\D/g, "");
        const masked = maskPhone(rawPhone);
        if (digits.length <= 4) {
          expect(masked).toBe("****");
        } else {
          expect(masked).toHaveLength(digits.length);
          expect(masked.endsWith(digits.slice(-4))).toBe(true);
          expect(masked.slice(0, -4)).toBe("*".repeat(digits.length - 4));
        }
      }),
      { numRuns: 200 },
    );
  });

  it("isAllowedMetaMediaUrl rejects non-HTTPS, ports, credentials, and lookalike hosts", () => {
    const allowedSuffixes = ["fbsbx.com", "fbcdn.net", "facebook.com", "whatsapp.net"];
    const adversarialUrlArb = fc.oneof(
      fc.webUrl(),
      fc.string(),
      fc.constantFrom(
        "http://lookaside.fbsbx.com/media/1",
        "https://evilfbsbx.com/media/1",
        "https://fbsbx.com.evil.example/media/1",
        "https://user:pass@lookaside.fbsbx.com/media/1",
        "https://lookaside.fbsbx.com:8443/media/1",
        "https://lookaside.fbsbx.com/whatsapp_business/attachments/1",
        "https://scontent.fbcdn.net/v/t62/audio.ogg",
      ),
    );

    fc.assert(
      fc.property(adversarialUrlArb, (candidate) => {
        const allowed = isAllowedMetaMediaUrl(candidate);
        if (!allowed) {
          return;
        }
        const parsed = new URL(candidate);
        expect(parsed.protocol).toBe("https:");
        expect(parsed.port).toBe("");
        expect(parsed.username).toBe("");
        expect(parsed.password).toBe("");
        const host = parsed.hostname.toLowerCase();
        expect(
          allowedSuffixes.some((suffix) => host === suffix || host.endsWith(`.${suffix}`)),
        ).toBe(true);
      }),
      { numRuns: 250 },
    );
  });

  it("extractMetaWebhookEvents never crashes on arbitrary malformed payloads and filters wrong phone_number_id", () => {
    const phoneIdArb = fc.stringMatching(/^\d{6,16}$/);
    const structuredPayloadArb = fc.record({
      payloadPhoneId: phoneIdArb,
      expectedId: phoneIdArb,
      fromPhone: fc.stringMatching(/^234\d{10}$/),
      msgId: fc.stringMatching(/^wamid\.[A-Za-z0-9]{6,20}$/),
      statusId: fc.stringMatching(/^wamid\.out\.[A-Za-z0-9]{6,20}$/),
      textBody: fc.string({ minLength: 1, maxLength: 120 }).filter((s) => s.trim().length > 0),
    });

    fc.assert(
      fc.property(
        structuredPayloadArb,
        ({ payloadPhoneId, expectedId, fromPhone, msgId, statusId, textBody }) => {
          const payload: MetaWebhookPayload = {
            object: "whatsapp_business_account",
            entry: [
              {
                id: "waba-prop",
                changes: [
                  {
                    field: "messages",
                    value: {
                      metadata: { phone_number_id: payloadPhoneId },
                      messages: [
                        {
                          id: msgId,
                          from: fromPhone,
                          type: "text",
                          text: { body: textBody },
                        },
                      ],
                      statuses: [{ id: statusId, status: "delivered", timestamp: "1760000000" }],
                    },
                  },
                ],
              },
            ],
          };

          const mismatched = extractMetaWebhookEvents(
            payload,
            payloadPhoneId === expectedId ? `${expectedId}9` : expectedId,
          );
          expect(mismatched.messages).toEqual([]);
          expect(mismatched.statuses).toEqual([]);

          const matched = extractMetaWebhookEvents(payload, payloadPhoneId);
          expect(matched.messages).toHaveLength(1);
          expect(matched.messages[0]?.phoneE164).toBe(`+${fromPhone}`);
          expect(matched.messages[0]?.dedupeKey).toBe(`meta:inbound:id:${msgId}`);
          expect(matched.statuses).toHaveLength(1);
          expect(matched.statuses[0]?.id).toBe(statusId);
        },
      ),
      { numRuns: 200 },
    );

    const malformedPayloadArb: fc.Arbitrary<MetaWebhookPayload> = fc.record(
      {
        object: fc.option(fc.string({ maxLength: 30 }), { nil: undefined }),
        entry: fc.option(
          fc.array(
            fc.record(
              {
                id: fc.option(fc.string({ maxLength: 20 }), { nil: undefined }),
                changes: fc.option(
                  fc.array(
                    fc.record(
                      {
                        field: fc.option(fc.constantFrom("messages", "account_alerts", ""), {
                          nil: undefined,
                        }),
                        value: fc.option(
                          fc.record(
                            {
                              metadata: fc.option(
                                fc.record(
                                  {
                                    phone_number_id: fc.option(fc.string({ maxLength: 20 }), {
                                      nil: undefined,
                                    }),
                                  },
                                  { requiredKeys: [] },
                                ),
                                { nil: undefined },
                              ),
                              messages: fc.option(
                                fc.array(
                                  fc.record(
                                    {
                                      id: fc.option(fc.string({ maxLength: 30 }), {
                                        nil: undefined,
                                      }),
                                      from: fc.option(fc.string({ maxLength: 25 }), {
                                        nil: undefined,
                                      }),
                                      type: fc.option(fc.string({ maxLength: 20 }), {
                                        nil: undefined,
                                      }),
                                    },
                                    { requiredKeys: [] },
                                  ),
                                  { maxLength: 3 },
                                ),
                                { nil: undefined },
                              ),
                              statuses: fc.option(
                                fc.array(
                                  fc.record(
                                    {
                                      id: fc.option(fc.string({ maxLength: 30 }), {
                                        nil: undefined,
                                      }),
                                      status: fc.option(fc.string({ maxLength: 20 }), {
                                        nil: undefined,
                                      }),
                                    },
                                    { requiredKeys: [] },
                                  ),
                                  { maxLength: 3 },
                                ),
                                { nil: undefined },
                              ),
                            },
                            { requiredKeys: [] },
                          ),
                          { nil: undefined },
                        ),
                      },
                      { requiredKeys: [] },
                    ),
                    { maxLength: 2 },
                  ),
                  { nil: undefined },
                ),
              },
              { requiredKeys: [] },
            ),
            { maxLength: 2 },
          ),
          { nil: undefined },
        ),
      },
      { requiredKeys: [] },
    );

    fc.assert(
      fc.property(malformedPayloadArb, fc.option(phoneIdArb), (payload, expectedId) => {
        const result = extractMetaWebhookEvents(payload, expectedId ?? undefined);

        for (const msg of result.messages) {
          expect(msg.phoneE164).toMatch(/^\+\d{8,15}$/);
          expect(msg.dedupeKey.length).toBeGreaterThan(0);
        }
        for (const status of result.statuses) {
          expect(status.id).toBeTruthy();
          expect(status.status).toBeTruthy();
        }
      }),
      { numRuns: 200 },
    );
  });

  it("buildOutboxItems always produces Meta-contract-valid interactive payloads across arbitrary vehicle cards, carousels, and galleries", () => {
    const imageUrlArb = fc.oneof(
      fc.constant(null),
      fc.constant("http://insecure.example.com/car.jpg"),
      fc.constant("not-a-url"),
      fc.constant("https://cdn.tripdly.com/cars/prado.jpg"),
      fc.constant("https://cdn.tripdly.com/cars/prado-interior.jpg"),
      fc.constant("https://cdn.tripdly.com/cars/prado-rear.jpg"),
    );
    const vehicleArb = fc.record({
      id: fc.stringMatching(/^car_[a-z0-9]{4,12}$/),
      caption: fc.string({ minLength: 1, maxLength: 1500 }).filter((s) => s.trim().length > 0),
      buttonTitle: fc.oneof(
        fc.string({ minLength: 0, maxLength: 60 }),
        fc.constantFrom("More Photos", "Show Other Cars", "✓ Select"),
      ),
      imageUrl: imageUrlArb,
      imageUrls: fc.array(
        fc.constantFrom(
          "https://cdn.tripdly.com/cars/prado.jpg",
          "https://cdn.tripdly.com/cars/prado-interior.jpg",
          "https://cdn.tripdly.com/cars/prado-rear.jpg",
          "http://insecure.example.com/x.jpg",
        ),
        { maxLength: 6 },
      ),
    });

    fc.assert(
      fc.property(
        fc.array(vehicleArb, { minLength: 1, maxLength: 8 }),
        fc.string({ minLength: 1, maxLength: 1500 }).filter((s) => s.trim().length > 0),
        (vehicles, introText) => {
          const uniqueVehicles = Array.from(new Map(vehicles.map((v) => [v.id, v])).values());
          const items = buildOutboxItems(
            {
              conversationId: "conv-prop",
              inboundMessageId: "msg-prop",
              stage: "presenting_options",
              paymentLink: null,
              holdExpiresAt: null,
              selectedOption: null,
              availableOptions: uniqueVehicles.map((v) =>
                buildVehicleOption({ id: v.id, imageUrl: v.imageUrl, imageUrls: v.imageUrls }),
              ),
            },
            {
              text: introText,
              vehicleCards: uniqueVehicles.map((v) => ({
                vehicleId: v.id,
                imageUrl: v.imageUrl,
                imageUrls: v.imageUrls,
                caption: v.caption,
                buttonId: `select_vehicle:${v.id}`,
                buttonTitle: v.buttonTitle,
              })),
            },
          );

          expect(items.length).toBeLessThanOrEqual(6);
          for (const item of items) {
            if (item.metaInteractive) {
              assertValidMetaInteractiveContract(item.metaInteractive);
            }
          }
        },
      ),
      { numRuns: 150 },
    );
  });

  it("buildOutboxItems always produces Meta-contract-valid interactive lists and photo gallery carousels", () => {
    const rowArb = fc.record({
      id: fc.string({ minLength: 0, maxLength: 40 }),
      title: fc.string({ minLength: 0, maxLength: 60 }),
      description: fc.option(fc.string({ minLength: 0, maxLength: 140 }), { nil: undefined }),
    });
    const sectionArb = fc.record({
      title: fc.option(fc.string({ minLength: 0, maxLength: 60 }), { nil: undefined }),
      rows: fc.array(rowArb, { minLength: 0, maxLength: 14 }),
    });

    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 1400 }).filter((s) => s.trim().length > 0),
        fc.string({ minLength: 0, maxLength: 40 }),
        fc.option(fc.string({ minLength: 0, maxLength: 100 }), { nil: undefined }),
        fc.array(sectionArb, { minLength: 0, maxLength: 5 }),
        (bodyText, buttonText, footerText, sections) => {
          const items = buildOutboxItems(
            {
              conversationId: "conv-list",
              inboundMessageId: "msg-list",
              stage: "collecting",
              paymentLink: null,
              holdExpiresAt: null,
              selectedOption: null,
              availableOptions: [],
            },
            {
              text: bodyText,
              interactive: {
                type: "list",
                buttonText,
                sections,
                footerText,
              },
            },
          );

          expect(items).toHaveLength(1);
          if (items[0]?.metaInteractive) {
            assertValidMetaInteractiveContract(items[0].metaInteractive);
          }
        },
      ),
      { numRuns: 150 },
    );

    fc.assert(
      fc.property(
        fc.stringMatching(/^car_[a-z0-9]{4,12}$/),
        fc.string({ minLength: 1, maxLength: 120 }).filter((s) => s.trim().length > 0),
        fc.string({ minLength: 1, maxLength: 1200 }).filter((s) => s.trim().length > 0),
        fc.array(
          fc.constantFrom(
            "https://cdn.tripdly.com/cars/1.jpg",
            "https://cdn.tripdly.com/cars/2.jpg",
            "https://cdn.tripdly.com/cars/3.jpg",
            "https://cdn.tripdly.com/cars/4.jpg",
            "https://cdn.tripdly.com/cars/5.jpg",
            "https://cdn.tripdly.com/cars/6.jpg",
            "http://insecure.example.com/bad.jpg",
          ),
          { minLength: 0, maxLength: 8 },
        ),
        (vehicleId, vehicleName, introText, imageUrls) => {
          const items = buildOutboxItems(
            {
              conversationId: "conv-gallery",
              inboundMessageId: "msg-gallery",
              stage: "presenting_options",
              paymentLink: null,
              holdExpiresAt: null,
              selectedOption: null,
              availableOptions: [],
            },
            {
              text: introText,
              photoGallery: {
                vehicleId,
                vehicleName,
                priceLabel: "₦150,000",
                imageUrls,
              },
            },
          );

          expect(items).toHaveLength(1);
          if (items[0]?.metaInteractive) {
            assertValidMetaInteractiveContract(items[0].metaInteractive);
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it("buildOutboxItems only emits cta_url for exact trusted Flutterwave checkout URLs and satisfies footer limits", () => {
    const host = "checkout.flutterwave.com";
    const paymentLinkArb = fc.oneof(
      fc.stringMatching(/^[A-Za-z0-9_-]{6,24}$/).map((id) => `https://${host}/v3/hosted/pay/${id}`),
      fc.webUrl(),
      fc.constant(`https://${host}/v3/hosted/pay/abc123?redirect=https://evil.com`),
      fc.constant(`https://evil.${host}/v3/hosted/pay/abc123`),
      fc.constant(`http://${host}/v3/hosted/pay/abc123`),
    );

    fc.assert(
      fc.property(
        paymentLinkArb,
        fc.string({ minLength: 1, maxLength: 1200 }).filter((s) => s.trim().length > 0),
        fc.option(fc.date({ min: new Date("2026-01-01"), max: new Date("2028-12-31") })),
        (paymentLink, bodyText, expiryDate) => {
          const items = buildOutboxItems(
            {
              conversationId: "conv-pay",
              inboundMessageId: "msg-pay",
              stage: "awaiting_payment",
              paymentLink,
              holdExpiresAt:
                expiryDate && !Number.isNaN(expiryDate.getTime()) ? expiryDate.toISOString() : null,
              selectedOption: buildVehicleOption({ id: "car_1" }),
              availableOptions: [],
            },
            { text: bodyText },
            { checkoutHost: host },
          );

          expect(items).toHaveLength(1);
          const [item] = items;
          if (item.metaInteractive) {
            assertValidMetaInteractiveContract(item.metaInteractive, host);
          } else {
            expect(item.textBody).toContain(paymentLink);
          }
        },
      ),
      { numRuns: 150 },
    );
  });

  it("normalizeMetaWhatsAppPhone, buildMetaInboundDedupeKey, and parseInteractiveReply uphold format invariants", () => {
    fc.assert(
      fc.property(
        fc.option(fc.oneof(fc.string({ maxLength: 32 }), fc.stringMatching(/^\+?\d{5,17}$/)), {
          nil: undefined,
        }),
        (rawPhone) => {
          const normalized = normalizeMetaWhatsAppPhone(rawPhone);
          const digits = rawPhone?.replaceAll(/\D/g, "") ?? "";
          if (digits.length >= 8 && digits.length <= 15) {
            expect(normalized).toBe(`+${digits}`);
          } else {
            expect(normalized).toBeNull();
          }
        },
      ),
      { numRuns: 250 },
    );

    fc.assert(
      fc.property(
        fc.option(fc.stringMatching(/^[A-Za-z0-9._-]{1,40}$/), { nil: undefined }),
        fc.string({ maxLength: 80 }),
        (id, body) => {
          const payload = id ? { id, text: { body } } : { from: "2348012345678", text: { body } };
          const key = buildMetaInboundDedupeKey(payload);
          expect(key).toBe(buildMetaInboundDedupeKey(payload));
          if (id) {
            expect(key).toBe(`meta:inbound:id:${id}`);
          } else {
            expect(key).toMatch(/^meta:inbound:hash:[a-f0-9]{64}$/);
          }
        },
      ),
      { numRuns: 200 },
    );

    fc.assert(
      fc.property(
        fc.stringMatching(/^[A-Za-z0-9:_-]{1,32}$/),
        fc.string({ minLength: 1, maxLength: 40 }).filter((s) => s.trim().length > 0),
        (id, title) => {
          expect(
            parseInteractiveReply({
              interactive: { type: "button_reply", button_reply: { id, title } },
            }),
          ).toEqual({ type: "button", buttonId: id, title });

          expect(
            parseInteractiveReply({
              interactive: { type: "list_reply", list_reply: { id, title } },
            }),
          ).toEqual({ type: "list_reply", listRowId: id, title });

          expect(parseInteractiveReply({ button: { payload: id, text: title } })).toEqual({
            type: "button",
            buttonId: id,
            title,
          });

          expect(parseInteractiveReply({ text: { body: title } })).toBeNull();
        },
      ),
      { numRuns: 200 },
    );
  });
});
