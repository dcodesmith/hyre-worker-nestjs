import React from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { sampleBooking, sampleBookingStatusWithReview } from "./email-previews/preview-data";
import { renderBookingStatusUpdateEmail } from "./emails";

beforeAll(() => {
  (globalThis as { React?: typeof React }).React = React;
});

describe("renderBookingStatusUpdateEmail", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("addresses the chauffeur and omits customer booking, pricing, and review links", async () => {
    vi.stubEnv("WEBSITE_URL", "https://app.example.com");
    vi.stubEnv("DOMAIN", "https://example.com");
    vi.stubEnv("APP_NAME", "Tripdly_API_Preview");

    const html = await renderBookingStatusUpdateEmail({
      ...sampleBookingStatusWithReview,
      recipientType: "chauffeur",
      recipientName: "OYEWOLE Driver",
    });

    expect(html).toContain("Oyewole");
    expect(html).toContain(`booking ${sampleBooking.bookingReference}`);
    expect(html).not.toContain(`/bookings/${sampleBooking.id}`);
    expect(html).not.toContain("View booking");
    expect(html).not.toContain("Your feedback");
    expect(html).not.toContain(sampleBooking.totalAmount);
    expect(html).not.toContain("Tripdly_API_Preview");
    expect(html).toContain("Tripdly");
  });

  it("keeps customer booking and review links for non-chauffeur recipients", async () => {
    vi.stubEnv("WEBSITE_URL", "https://app.example.com");
    vi.stubEnv("DOMAIN", "https://example.com");

    const html = await renderBookingStatusUpdateEmail(sampleBookingStatusWithReview);

    expect(html).toContain("Alex");
    expect(html).toContain(`/bookings/${sampleBooking.id}`);
    expect(html).toContain("View booking");
    expect(html).toContain("Your feedback");
    expect(html).toContain("https://app.example.com/email-logo-pill-400x112.png");
    expect(html).toContain('alt="Tripdly"');
    expect(html).not.toContain("Dancing Script");
  });

  it("falls back to plain brand text when WEBSITE_URL is unavailable", async () => {
    vi.stubEnv("WEBSITE_URL", "#");
    vi.stubEnv("DOMAIN", "#");

    const html = await renderBookingStatusUpdateEmail(sampleBookingStatusWithReview);

    expect(html).toContain("Tripdly");
    expect(html).not.toContain("/email-logo-pill-400x112.png");
    expect(html).not.toContain("Dancing Script");
  });
});
