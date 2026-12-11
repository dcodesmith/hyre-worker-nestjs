import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ConfigService } from "@nestjs/config";
import { Test } from "@nestjs/testing";
import { describe, expect, it, vi } from "vitest";
import { mockPinoLoggerToken } from "@/testing/nest-pino-logger.mock";
import {
  createMockAxiosInstance,
  createMockHttpClientService,
} from "../http-client/http-client.fixtures";
import { HttpClientService } from "../http-client/http-client.service";
import { MetaWhatsAppClient } from "../whatsapp/meta-whatsapp.client";
import {
  CHAUFFEUR_RECIPIENT_TYPE,
  CLIENT_RECIPIENT_TYPE,
  FLEET_OWNER_RECIPIENT_TYPE,
} from "./notification.const";
import { NotificationType } from "./notification.interface";
import {
  BOOKING_CANCELLED_TEMPLATE_KIND,
  BOOKING_CONFIRMED_TEMPLATE_KIND,
  BOOKING_EXTENSION_CONFIRMED_TEMPLATE_KIND,
  BOOKING_REMINDER_TEMPLATE_KIND,
  BOOKING_STATUS_TEMPLATE_KIND,
  FLEET_OWNER_NEW_BOOKING_TEMPLATE_KIND,
  FLIGHT_UPDATE_TEMPLATE_KIND,
  PAYOUT_STATUS_TEMPLATE_KIND,
  REFUND_STATUS_TEMPLATE_KIND,
  type RecipientType,
  type TemplateData,
} from "./template-data.interface";
import {
  BookingCancelledMapper,
  BookingConfirmedMapper,
  BookingExtensionConfirmedMapper,
  BookingReminderEndMapper,
  BookingReminderStartMapper,
  BookingStatusMapper,
  FleetOwnerNewBookingMapper,
  FlightUpdateMapper,
  PayoutStatusMapper,
  RefundStatusMapper,
  type TemplateVariableMapper,
} from "./template-mappers";
import {
  META_WHATSAPP_TEMPLATE_NAMES,
  META_WHATSAPP_TEMPLATE_PARAM_COUNTS,
} from "./whatsapp.const";
import { Template } from "./whatsapp.interface";
import { WhatsAppService } from "./whatsapp.service";

interface DocumentedTemplate {
  name: string;
  declaredVarCount: number;
  body: string;
}

const DOC_PATH = resolve(process.cwd(), "docs/meta-whatsapp-templates.md");

function parseDocumentedTemplates(): DocumentedTemplate[] {
  const markdown = readFileSync(DOC_PATH, "utf8");
  const sections = markdown.split(/^## \d+\.\s+/m).slice(1);

  return sections.map((section) => {
    const nameMatch = /^`([a-z0-9_]+)`/m.exec(section);
    if (!nameMatch) {
      throw new Error(`Missing template name heading in section:\n${section.slice(0, 120)}`);
    }

    const varCountMatch = /^- \*\*Variables \((\d+)\):\*\*/m.exec(section);
    if (!varCountMatch) {
      throw new Error(`Missing Variables (N) line for template ${nameMatch[1]}`);
    }

    const bodySection = section.split("- **Body:**")[1]?.split(/^---$/m)[0] ?? "";
    const bodyLines = bodySection
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith(">"))
      .map((line) => line.replace(/^>\s?/, ""));

    return {
      name: nameMatch[1],
      declaredVarCount: Number(varCountMatch[1]),
      body: bodyLines.join("\n").trim(),
    };
  });
}

const BASE_BOOKING_FIELDS = {
  id: "booking-123",
  bookingReference: "BK-12345678",
  customerName: "Ada Lovelace",
  customerEmail: "ada@example.com",
  customerPhone: "+2348012345678",
  ownerName: "Tunde Bakare",
  chauffeurName: "Emeka Obi",
  chauffeurPhoneNumber: "+2348099990002",
  carName: "Mercedes-Benz S-Class (2024)",
  title: "started",
  status: "active",
  cancellationReason: "Change of travel plans",
  pickupLocation: "Victoria Island, Lagos",
  returnLocation: "Ikoyi, Lagos",
  startDate: "Dec 15, 2026 at 9:00 AM",
  endDate: "Dec 15, 2026 at 9:00 PM",
  totalAmount: "₦350,000.00",
};

const BASE_REMINDER_FIELDS = {
  bookingLegId: "leg-123",
  bookingId: "booking-123",
  bookingReference: "BK-12345678",
  customerName: "Ada Lovelace",
  customerEmail: "ada@example.com",
  customerPhone: "+2348012345678",
  chauffeurName: "Emeka Obi",
  chauffeurEmail: "emeka@example.com",
  chauffeurPhone: "+2348099990002",
  carName: "Mercedes-Benz S-Class (2024)",
  legStartTime: "9:00 AM",
  legEndTime: "9:00 PM",
  pickupLocation: "Victoria Island, Lagos",
  returnLocation: "Ikoyi, Lagos",
  legDate: "December 15, 2026",
  subject: "Booking Reminder",
};

const ALL_TEMPLATE_SCENARIOS: Array<{
  template: Template;
  mapper: TemplateVariableMapper;
  type: NotificationType;
  recipientType: RecipientType;
  templateData: TemplateData;
}> = [
  {
    template: Template.BookingConfirmation,
    mapper: new BookingConfirmedMapper(),
    type: NotificationType.BOOKING_CONFIRMED,
    recipientType: CLIENT_RECIPIENT_TYPE,
    templateData: {
      templateKind: BOOKING_CONFIRMED_TEMPLATE_KIND,
      subject: "Booking Confirmed",
      ...BASE_BOOKING_FIELDS,
    },
  },
  {
    template: Template.BookingStatusUpdate,
    mapper: new BookingStatusMapper(),
    type: NotificationType.BOOKING_STATUS_CHANGE,
    recipientType: CLIENT_RECIPIENT_TYPE,
    templateData: {
      templateKind: BOOKING_STATUS_TEMPLATE_KIND,
      subject: "Booking Active",
      oldStatus: "confirmed",
      newStatus: "active",
      ...BASE_BOOKING_FIELDS,
    },
  },
  {
    template: Template.ClientBookingLegStartReminder,
    mapper: new BookingReminderStartMapper(),
    type: NotificationType.BOOKING_REMINDER_START,
    recipientType: CLIENT_RECIPIENT_TYPE,
    templateData: {
      templateKind: BOOKING_REMINDER_TEMPLATE_KIND,
      recipientType: CLIENT_RECIPIENT_TYPE,
      ...BASE_REMINDER_FIELDS,
    },
  },
  {
    template: Template.ChauffeurBookingLegStartReminder,
    mapper: new BookingReminderStartMapper(),
    type: NotificationType.BOOKING_REMINDER_START,
    recipientType: CHAUFFEUR_RECIPIENT_TYPE,
    templateData: {
      templateKind: BOOKING_REMINDER_TEMPLATE_KIND,
      recipientType: CHAUFFEUR_RECIPIENT_TYPE,
      ...BASE_REMINDER_FIELDS,
    },
  },
  {
    template: Template.ClientBookingLegEndReminder,
    mapper: new BookingReminderEndMapper(),
    type: NotificationType.BOOKING_REMINDER_END,
    recipientType: CLIENT_RECIPIENT_TYPE,
    templateData: {
      templateKind: BOOKING_REMINDER_TEMPLATE_KIND,
      recipientType: CLIENT_RECIPIENT_TYPE,
      ...BASE_REMINDER_FIELDS,
    },
  },
  {
    template: Template.ChauffeurBookingLegEndReminder,
    mapper: new BookingReminderEndMapper(),
    type: NotificationType.BOOKING_REMINDER_END,
    recipientType: CHAUFFEUR_RECIPIENT_TYPE,
    templateData: {
      templateKind: BOOKING_REMINDER_TEMPLATE_KIND,
      recipientType: CHAUFFEUR_RECIPIENT_TYPE,
      ...BASE_REMINDER_FIELDS,
    },
  },
  {
    template: Template.BookingCancellationClient,
    mapper: new BookingCancelledMapper(),
    type: NotificationType.BOOKING_CANCELLED,
    recipientType: CLIENT_RECIPIENT_TYPE,
    templateData: {
      templateKind: BOOKING_CANCELLED_TEMPLATE_KIND,
      subject: "Booking Cancelled",
      ...BASE_BOOKING_FIELDS,
    },
  },
  {
    template: Template.BookingCancellationFleetOwner,
    mapper: new BookingCancelledMapper(),
    type: NotificationType.BOOKING_CANCELLED,
    recipientType: FLEET_OWNER_RECIPIENT_TYPE,
    templateData: {
      templateKind: BOOKING_CANCELLED_TEMPLATE_KIND,
      subject: "Booking Cancelled",
      ...BASE_BOOKING_FIELDS,
    },
  },
  {
    template: Template.FleetOwnerBookingNotification,
    mapper: new FleetOwnerNewBookingMapper(),
    type: NotificationType.FLEET_OWNER_NEW_BOOKING,
    recipientType: FLEET_OWNER_RECIPIENT_TYPE,
    templateData: {
      templateKind: FLEET_OWNER_NEW_BOOKING_TEMPLATE_KIND,
      subject: "New Booking Confirmed",
      ...BASE_BOOKING_FIELDS,
    },
  },
  {
    template: Template.BookingExtensionConfirmation,
    mapper: new BookingExtensionConfirmedMapper(),
    type: NotificationType.BOOKING_EXTENSION_CONFIRMED,
    recipientType: CLIENT_RECIPIENT_TYPE,
    templateData: {
      templateKind: BOOKING_EXTENSION_CONFIRMED_TEMPLATE_KIND,
      subject: "Booking Extended",
      ...BASE_BOOKING_FIELDS,
      legDate: "December 15, 2026",
      extensionHours: 2,
      from: "9:00 PM",
      to: "11:00 PM",
    },
  },
  {
    template: Template.FlightOperationalUpdate,
    mapper: new FlightUpdateMapper(),
    type: NotificationType.FLIGHT_DELAYED,
    recipientType: CLIENT_RECIPIENT_TYPE,
    templateData: {
      templateKind: FLIGHT_UPDATE_TEMPLATE_KIND,
      subject: "Flight Update",
      recipientName: "Ada Lovelace",
      flightNumber: "BA74",
      bookingReference: "BK-12345678",
      updateTitle: "Flight Delayed",
      updateBody: "BA74 is delayed by 45 minutes.",
      expectedArrival: "15:15 WAT",
      pickupActivationTime: "14:45 WAT",
      arrivalLocation: "MMIA Terminal 2, Lagos",
    },
  },
  {
    template: Template.PayoutSucceeded,
    mapper: new PayoutStatusMapper(),
    type: NotificationType.PAYOUT_STATUS_CHANGED,
    recipientType: FLEET_OWNER_RECIPIENT_TYPE,
    templateData: {
      templateKind: PAYOUT_STATUS_TEMPLATE_KIND,
      subject: "Payout Sent",
      recipientName: "Tunde Bakare",
      amount: "₦280,000.00",
      bookingReference: "BK-12345678",
      payoutTransactionId: "payout-123",
      status: "PAID_OUT",
    },
  },
  {
    template: Template.RefundSucceeded,
    mapper: new RefundStatusMapper(),
    type: NotificationType.REFUND_STATUS_CHANGED,
    recipientType: CLIENT_RECIPIENT_TYPE,
    templateData: {
      templateKind: REFUND_STATUS_TEMPLATE_KIND,
      subject: "Refund Processed",
      recipientName: "Ada Lovelace",
      amount: "₦350,000.00",
      bookingReference: "BK-12345678",
      paymentId: "payment-123",
      refundId: "refund-123",
      status: "REFUNDED",
    },
  },
];

describe("Transactional Meta WhatsApp templates contract", () => {
  it("keeps docs/meta-whatsapp-templates.md, template names, and param counts 1-to-1 and Meta-compliant", () => {
    const documented = parseDocumentedTemplates();
    const docByName = new Map(documented.map((entry) => [entry.name, entry]));
    const codeNames = Object.values(META_WHATSAPP_TEMPLATE_NAMES);

    expect(new Set(codeNames).size).toBe(codeNames.length);
    expect(documented.length).toBe(codeNames.length);

    for (const templateKey of Object.values(Template)) {
      const name = META_WHATSAPP_TEMPLATE_NAMES[templateKey];
      const expectedCount = META_WHATSAPP_TEMPLATE_PARAM_COUNTS[templateKey];
      const doc = docByName.get(name);

      expect(name).toMatch(/^[a-z0-9_]+$/);
      expect(doc, `Missing template "${name}" in docs/meta-whatsapp-templates.md`).toBeDefined();
      if (!doc) continue;

      expect(doc.declaredVarCount).toBe(expectedCount);
      expect(doc.body.length).toBeGreaterThan(0);
      expect(doc.body.length).toBeLessThanOrEqual(1024);

      const placeholders = [...doc.body.matchAll(/\{\{(\d+)\}\}/g)].map((match) =>
        Number(match[1]),
      );
      const uniqueSorted = [...new Set(placeholders)].sort((a, b) => a - b);
      expect(uniqueSorted).toEqual(Array.from({ length: expectedCount }, (_, idx) => idx + 1));

      // Meta rejects templates that start or end directly on a variable (even with trailing punctuation).
      expect(doc.body).not.toMatch(/^\{\{\d+\}\}/);
      expect(doc.body).not.toMatch(/\{\{\d+\}\}[.)!?\s]*$/);
    }
  });

  it("maps every transactional Template through WhatsAppService and MetaWhatsAppClient into a valid Meta Graph payload", async () => {
    const coveredTemplates = new Set(ALL_TEMPLATE_SCENARIOS.map((scenario) => scenario.template));
    expect(coveredTemplates).toEqual(new Set(Object.values(Template)));

    const mockHttpClient = createMockAxiosInstance();
    const mockHttpClientService = createMockHttpClientService(mockHttpClient);
    const config: Record<string, string> = {
      META_WHATSAPP_ACCESS_TOKEN: "meta-test-token",
      META_WHATSAPP_PHONE_NUMBER_ID: "109876543210",
      META_WHATSAPP_API_VERSION: "v22.0",
      META_WHATSAPP_TEMPLATE_LANGUAGE: "en",
    };

    const module = await Test.createTestingModule({
      providers: [
        WhatsAppService,
        MetaWhatsAppClient,
        {
          provide: ConfigService,
          useValue: { get: vi.fn((key: string) => config[key]) },
        },
        {
          provide: HttpClientService,
          useValue: mockHttpClientService,
        },
      ],
    })
      .useMocker(mockPinoLoggerToken)
      .compile();

    const whatsAppService = module.get(WhatsAppService);

    for (const scenario of ALL_TEMPLATE_SCENARIOS) {
      mockHttpClient.post.mockResolvedValueOnce({
        status: 200,
        data: { messages: [{ id: `wamid.${scenario.template}` }] },
      });

      const resolvedKey = scenario.mapper.getTemplateKey(scenario.type, scenario.recipientType);
      expect(resolvedKey).toBe(scenario.template);

      const variables = scenario.mapper.mapVariables(scenario.templateData, scenario.recipientType);
      const expectedCount = META_WHATSAPP_TEMPLATE_PARAM_COUNTS[scenario.template];
      expect(Object.keys(variables)).toHaveLength(expectedCount);

      const result = await whatsAppService.sendMessage({
        to: "+234 801-234-5678",
        templateKey: scenario.template,
        variables,
      });

      expect(result).toEqual({ messageId: `wamid.${scenario.template}` });
      const lastCall = mockHttpClient.post.mock.calls.at(-1);
      expect(lastCall?.[0]).toBe("/109876543210/messages");
      expect(lastCall?.[1]).toMatchObject({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: "2348012345678",
        type: "template",
        template: {
          name: META_WHATSAPP_TEMPLATE_NAMES[scenario.template],
          language: { code: "en" },
        },
      });

      const bodyParams = (
        lastCall?.[1] as {
          template: { components: Array<{ type: string; parameters: Array<{ text: string }> }> };
        }
      ).template.components[0].parameters;
      expect(bodyParams).toHaveLength(expectedCount);
      for (const param of bodyParams) {
        expect(param.text.length).toBeGreaterThan(0);
        expect(param.text.length).toBeLessThanOrEqual(500);
        expect(param.text).not.toMatch(/[\r\n\t]/);
        expect(param.text).not.toMatch(/ {5,}/);
      }
    }

    // Rejects unknown template keys before issuing any Meta HTTP request.
    const callsBeforeUnknown = mockHttpClient.post.mock.calls.length;
    await expect(
      whatsAppService.sendMessage({
        to: "+2348012345678",
        templateKey: "unknownTemplate" as Template,
        variables: {},
      }),
    ).rejects.toThrow("WhatsApp template is not configured");
    expect(mockHttpClient.post.mock.calls).toHaveLength(callsBeforeUnknown);
  });

  it("respects custom META_WHATSAPP_TEMPLATE_LANGUAGE when configured", async () => {
    const mockHttpClient = createMockAxiosInstance();
    const mockHttpClientService = createMockHttpClientService(mockHttpClient);
    mockHttpClient.post.mockResolvedValueOnce({
      status: 200,
      data: { messages: [{ id: "wamid.lang" }] },
    });

    const module = await Test.createTestingModule({
      providers: [
        WhatsAppService,
        MetaWhatsAppClient,
        {
          provide: ConfigService,
          useValue: {
            get: vi.fn(
              (key: string) =>
                ({
                  META_WHATSAPP_ACCESS_TOKEN: "meta-test-token",
                  META_WHATSAPP_PHONE_NUMBER_ID: "109876543210",
                  META_WHATSAPP_API_VERSION: "v22.0",
                  META_WHATSAPP_TEMPLATE_LANGUAGE: "en_GB",
                })[key],
            ),
          },
        },
        {
          provide: HttpClientService,
          useValue: mockHttpClientService,
        },
      ],
    })
      .useMocker(mockPinoLoggerToken)
      .compile();

    const whatsAppService = module.get(WhatsAppService);
    await whatsAppService.sendMessage({
      to: "+2348012345678",
      templateKey: Template.RefundSucceeded,
      variables: { "1": "Ada", "2": "₦50,000", "3": "BK-12345678" },
    });

    expect(mockHttpClient.post).toHaveBeenCalledWith(
      "/109876543210/messages",
      expect.objectContaining({
        template: expect.objectContaining({
          name: "refund_succeeded",
          language: { code: "en_GB" },
        }),
      }),
    );
  });
});
