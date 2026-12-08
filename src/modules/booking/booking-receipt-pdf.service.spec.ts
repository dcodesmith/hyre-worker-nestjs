import { PDFDocument } from "pdf-lib";
import { describe, expect, it } from "vitest";
import { BookingReceiptPdfService } from "./booking-receipt-pdf.service";

describe("BookingReceiptPdfService", () => {
  it("renders a single-page branded monochrome PDF receipt", async () => {
    const service = new BookingReceiptPdfService();
    const buffer = await service.render({
      bookingReference: "TRIP-123",
      generatedAt: new Date("2026-08-31T12:00:00.000Z"),
      customerName: "Ada Customer",
      vehicle: "Toyota Camry (2025, Black)",
      chauffeurName: "Tunde Driver",
      bookingStart: new Date("2026-08-20T08:00:00.000Z"),
      bookingEnd: new Date("2026-08-20T20:00:00.000Z"),
      pickupLocation: "Lagos Airport",
      returnLocation: "Victoria Island",
      paymentStatus: "PAID",
      paymentReference: "booking_booking-1",
      currency: "NGN",
      lineItems: [
        { label: "Base booking charge", amount: 100000 },
        { label: "Platform service fee", amount: 5500 },
        { label: "VAT (7.5%)", amount: 7912.5 },
      ],
      totalPaid: 113412.5,
    });

    expect(buffer.subarray(0, 5).toString("ascii")).toBe("%PDF-");
    const parsed = await PDFDocument.load(buffer);
    expect(parsed.getPageCount()).toBe(1);
    expect(parsed.getTitle()).toBe("Tripdly receipt TRIP-123");
    expect(parsed.getAuthor()).toBe("Tripdly");
  });
});
