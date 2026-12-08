import { Injectable } from "@nestjs/common";
import { PDFDocument, type PDFFont, type PDFPage, rgb, StandardFonts } from "pdf-lib";
import type { BookingReceiptModel } from "./booking-receipt.model";

const PAGE_WIDTH = 595.28;
const PAGE_HEIGHT = 841.89;
const MARGIN = 48;
const CONTENT_WIDTH = PAGE_WIDTH - MARGIN * 2;
const INK = rgb(0, 0, 0);
const MUTED = rgb(0.42, 0.42, 0.45);
const SUBTLE_RULE = rgb(0.84, 0.84, 0.86);

// Canonical Tripdly horizontal lockup (viewBox 0 0 397.25 100.35; Urbanist SemiBold 600 wordmark)
const LOGO_SCALE = 0.26;
const LOGO_WORDMARK_OFFSET_X = 133.39;
const LOGO_WORDMARK_OFFSET_Y = 6.96;
const LOGO_BASELINE_Y = 77;
const LOGO_MARK_PATH =
  "M63.82 2.6 A4.71 4.71 0 0 1 72.25 6.82 L36.26 78.79 A4.71 4.71 0 0 1 27.84 74.57 C30.93 68.39 29.74 64.1 20.69 64.1 L4.71 64.1 A4.71 4.71 0 0 1 4.71 54.68 L17.39 54.68 C29.62 54.68 41.61 47.01 47.36 35.51 Z M73.46 39.33 A4.71 4.71 0 0 1 81.88 43.54 C78.79 49.73 79.97 54.68 89.03 54.68 L104.68 54.68 A4.71 4.71 0 0 1 104.68 64.1 L92 64.1 C79.76 64.1 67.77 71.77 62.02 83.27 L54.95 97.4 A4.71 4.71 0 0 1 46.53 93.18 Z";
const LOGO_WORDMARK_PATH =
  "M26.94 33.06 L17.14 33.06 L17.09 70.04 L7.38 70.04 L7.42 33.06 L0 33.06 L0 23.35 L7.42 23.35 L7.38 8.68 L17.09 8.68 L17.14 23.35 L26.94 23.35 Z M34.55 70.04 L34.55 23.35 L44.26 23.35 L44.26 28.3 Q46.69 25.4 50.24 23.72 Q53.79 22.04 57.9 22.04 Q60.51 22.04 63.08 22.74 L59.21 32.54 Q57.39 31.84 55.56 31.84 Q52.48 31.84 49.91 33.36 Q47.35 34.88 45.81 37.45 Q44.26 40.02 44.26 43.14 L44.26 70.04 Z M68.87 23.35 L78.58 23.35 L78.58 70.04 L68.87 70.04 Z M73.82 16.58 Q71.58 16.58 70.09 15.13 Q68.59 13.68 68.59 11.49 Q68.59 9.34 70.09 7.87 Q71.58 6.4 73.77 6.4 Q75.92 6.4 77.42 7.87 Q78.91 9.34 78.91 11.49 Q78.91 13.68 77.44 15.13 Q75.97 16.58 73.82 16.58 Z M98.75 93.39 L89.04 93.39 L89.04 23.35 L98.75 23.35 L98.75 30.21 Q101.09 26.61 104.73 24.37 Q108.37 22.13 113.32 22.13 Q118.41 22.13 122.87 24.05 Q127.33 25.96 130.69 29.35 Q134.05 32.73 135.97 37.17 Q137.88 41.6 137.88 46.69 Q137.88 51.78 135.97 56.26 Q134.05 60.75 130.69 64.13 Q127.33 67.52 122.87 69.43 Q118.41 71.35 113.32 71.35 Q108.37 71.35 104.73 69.08 Q101.09 66.82 98.75 63.27 Z M113.23 31.52 Q109.17 31.52 106.09 33.57 Q103 35.63 101.28 39.06 Q99.55 42.49 99.55 46.69 Q99.55 50.89 101.28 54.35 Q103 57.81 106.09 59.86 Q109.17 61.91 113.23 61.91 Q117.25 61.91 120.61 59.88 Q123.97 57.85 125.98 54.4 Q127.98 50.94 127.98 46.69 Q127.98 42.54 126 39.08 Q124.02 35.63 120.65 33.57 Q117.29 31.52 113.23 31.52 Z M182.47 0 L192.19 0 L192.19 70.04 L182.47 70.04 L182.47 63.18 Q180.19 66.82 176.5 69.04 Q172.81 71.25 167.86 71.25 Q162.77 71.25 158.33 69.34 Q153.9 67.42 150.51 64.04 Q147.13 60.65 145.21 56.22 Q143.3 51.78 143.3 46.69 Q143.3 41.6 145.21 37.14 Q147.13 32.68 150.51 29.3 Q153.9 25.91 158.33 24 Q162.77 22.09 167.86 22.09 Q172.81 22.09 176.5 24.3 Q180.19 26.52 182.47 30.12 Z M167.95 61.87 Q172.06 61.87 175.14 59.84 Q178.23 57.81 179.93 54.35 Q181.63 50.89 181.63 46.69 Q181.63 42.44 179.91 38.99 Q178.18 35.53 175.12 33.5 Q172.06 31.47 167.95 31.47 Q163.89 31.47 160.55 33.53 Q157.21 35.58 155.23 39.04 Q153.25 42.49 153.25 46.69 Q153.25 50.94 155.28 54.37 Q157.31 57.81 160.65 59.84 Q163.98 61.87 167.95 61.87 Z M202.65 70.04 L202.65 0 L212.36 0 L212.36 70.04 Z M253.49 23.35 L263.86 23.35 L238.27 93.39 L227.95 93.39 L236.4 70.04 L219.64 23.35 L230.24 23.35 L241.26 56.73 Z";

@Injectable()
export class BookingReceiptPdfService {
  async render(receipt: BookingReceiptModel): Promise<Buffer> {
    const document = await PDFDocument.create();
    document.setTitle(`Tripdly receipt ${receipt.bookingReference}`);
    document.setAuthor("Tripdly");
    document.setCreator("Tripdly");
    document.setCreationDate(receipt.generatedAt);

    const regular = await document.embedFont(StandardFonts.Helvetica);
    const bold = await document.embedFont(StandardFonts.HelveticaBold);
    const page = document.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
    const headerTopY = PAGE_HEIGHT - MARGIN;

    page.drawSvgPath(LOGO_MARK_PATH, {
      x: MARGIN,
      y: headerTopY,
      scale: LOGO_SCALE,
      color: INK,
    });
    page.drawSvgPath(LOGO_WORDMARK_PATH, {
      x: MARGIN + LOGO_WORDMARK_OFFSET_X * LOGO_SCALE,
      y: headerTopY - LOGO_WORDMARK_OFFSET_Y * LOGO_SCALE,
      scale: LOGO_SCALE,
      color: INK,
    });
    page.drawText("RECEIPT", {
      x: PAGE_WIDTH - MARGIN - bold.widthOfTextAtSize("RECEIPT", 16),
      y: headerTopY - LOGO_BASELINE_Y * LOGO_SCALE,
      size: 16,
      font: bold,
      color: INK,
    });
    let y = headerTopY - 40;
    page.drawLine({
      start: { x: MARGIN, y },
      end: { x: PAGE_WIDTH - MARGIN, y },
      thickness: 1.5,
      color: INK,
    });
    y -= 30;

    y = this.drawDetail(page, regular, bold, y, "Booking reference", receipt.bookingReference);
    y = this.drawDetail(page, regular, bold, y, "Issued", this.formatDate(receipt.generatedAt));
    if (receipt.customerName) {
      y = this.drawDetail(page, regular, bold, y, "Customer", receipt.customerName);
    }
    y = this.drawDetail(page, regular, bold, y, "Vehicle", receipt.vehicle);
    if (receipt.chauffeurName) {
      y = this.drawDetail(page, regular, bold, y, "Chauffeur", receipt.chauffeurName);
    }
    y = this.drawDetail(
      page,
      regular,
      bold,
      y,
      "Booking period",
      `${this.formatDate(receipt.bookingStart)} - ${this.formatDate(receipt.bookingEnd)}`,
    );
    y = this.drawDetail(page, regular, bold, y, "Pickup", receipt.pickupLocation);
    y = this.drawDetail(page, regular, bold, y, "Return", receipt.returnLocation);
    y = this.drawDetail(
      page,
      regular,
      bold,
      y,
      "Payment status",
      receipt.paymentStatus.replaceAll("_", " "),
    );
    y = this.drawDetail(page, regular, bold, y, "Payment reference", receipt.paymentReference);
    y -= 14;

    page.drawText("Payment breakdown", { x: MARGIN, y, size: 14, font: bold, color: INK });
    y -= 12;
    page.drawLine({
      start: { x: MARGIN, y },
      end: { x: PAGE_WIDTH - MARGIN, y },
      thickness: 0.75,
      color: SUBTLE_RULE,
    });
    y -= 22;

    for (const item of receipt.lineItems) {
      page.drawText(this.fitText(item.label, regular, 10, CONTENT_WIDTH - 130), {
        x: MARGIN,
        y,
        size: 10,
        font: regular,
        color: INK,
      });
      const amount = this.formatMoney(item.amount, receipt.currency);
      page.drawText(amount, {
        x: PAGE_WIDTH - MARGIN - regular.widthOfTextAtSize(amount, 10),
        y,
        size: 10,
        font: regular,
        color: INK,
      });
      y -= 21;
    }

    page.drawLine({
      start: { x: MARGIN, y: y + 5 },
      end: { x: PAGE_WIDTH - MARGIN, y: y + 5 },
      thickness: 1,
      color: INK,
    });
    const totalLabel = "Total paid";
    const total = this.formatMoney(receipt.totalPaid, receipt.currency);
    page.drawText(totalLabel, { x: MARGIN, y: y - 12, size: 13, font: bold, color: INK });
    page.drawText(total, {
      x: PAGE_WIDTH - MARGIN - bold.widthOfTextAtSize(total, 13),
      y: y - 12,
      size: 13,
      font: bold,
      color: INK,
    });

    page.drawText("Thank you for your business", {
      x: MARGIN,
      y: MARGIN + 24,
      size: 12,
      font: bold,
      color: INK,
    });
    page.drawText("This is a customer payment receipt, not a tax invoice.", {
      x: MARGIN,
      y: MARGIN + 7,
      size: 8,
      font: regular,
      color: MUTED,
    });

    return Buffer.from(await document.save());
  }

  private drawDetail(
    page: PDFPage,
    regular: PDFFont,
    bold: PDFFont,
    y: number,
    label: string,
    value: string,
  ): number {
    page.drawText(label, { x: MARGIN, y, size: 9, font: bold, color: MUTED });
    page.drawText(this.fitText(value, regular, 10, CONTENT_WIDTH - 130), {
      x: MARGIN + 130,
      y,
      size: 10,
      font: regular,
      color: INK,
    });
    return y - 20;
  }

  private fitText(value: string, font: PDFFont, size: number, maxWidth: number): string {
    const text = value
      .normalize("NFKD")
      .replaceAll(/\p{Mark}/gu, "")
      .replaceAll(/[^\x20-\x7e]/g, "?");
    if (font.widthOfTextAtSize(text, size) <= maxWidth) return text;

    let truncated = text.slice(0, 120);
    while (truncated.length > 1 && font.widthOfTextAtSize(`${truncated}...`, size) > maxWidth) {
      truncated = truncated.slice(0, -1);
    }
    return `${truncated}...`;
  }

  private formatDate(value: Date): string {
    return new Intl.DateTimeFormat("en-GB", {
      dateStyle: "medium",
      timeStyle: "short",
      hour12: true,
      timeZone: "Africa/Lagos",
    }).format(value);
  }

  private formatMoney(amount: number, currency: string): string {
    const formatted = new Intl.NumberFormat("en-NG", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(Math.abs(amount));
    return `${amount < 0 ? "-" : ""}${currency} ${formatted}`;
  }
}
