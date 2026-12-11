import { describe, expect, it } from "vitest";
import {
  formatCurrency,
  formatDate,
  generateBookingReference,
  getCustomerDetails,
  getUserDisplayName,
  maskEmail,
  maskPhone,
  normaliseBookingDetails,
  normaliseBookingLegDetails,
} from "./helper";
import {
  createBooking,
  createBookingLeg,
  createCar,
  createChauffeur,
  createOwner,
  createUser,
} from "./helper.fixtures";

describe("Helper Functions", () => {
  describe("maskEmail", () => {
    it("should mask email with single character local part", () => {
      expect(maskEmail("a@example.com")).toBe("a***@example.com");
    });

    it("should mask email with multi-character local part", () => {
      expect(maskEmail("user@example.com")).toBe("u***@example.com");
    });

    it("should mask email with long local part", () => {
      expect(maskEmail("verylongemail@test.org")).toBe("v***@test.org");
    });

    it("should preserve domain", () => {
      expect(maskEmail("john@subdomain.example.co.uk")).toBe("j***@subdomain.example.co.uk");
    });

    it("should return *** for invalid email without @", () => {
      expect(maskEmail("invalidemail")).toBe("***");
    });

    it("should handle empty local part", () => {
      expect(maskEmail("@example.com")).toBe("***@example.com");
    });
  });

  describe("maskPhone", () => {
    it("should mask all but the last 4 digits", () => {
      expect(maskPhone("+2348012345678")).toBe("*********5678");
      expect(maskPhone("whatsapp:+44 7700 900123")).toBe("********0123");
    });

    it("should return **** when 4 or fewer digits are present", () => {
      expect(maskPhone("1234")).toBe("****");
      expect(maskPhone("")).toBe("****");
    });
  });

  describe("formatCurrency", () => {
    it("should handle zero amount", () => {
      expect(formatCurrency(0)).toContain("₦0");
    });

    it("should handle decimal amounts", () => {
      expect(formatCurrency(1500.5)).toEqual("₦1,500.50");
    });
  });

  describe("getUserDisplayName", () => {
    it("should return user name when available", () => {
      const booking = createBooking({ user: createUser() });
      const result = getUserDisplayName(booking, "user");

      expect(result).toBe("John Doe");
    });

    it("should fallback to username when name not available", () => {
      const booking = createBooking({ user: createUser({ name: null, username: "johndoe" }) });
      const result = getUserDisplayName(booking, "user");

      expect(result).toBe("johndoe");
    });

    it("should return Customer when no user details available", () => {
      const user = createUser({ name: null, username: null, email: null });
      const booking = createBooking({ user });
      const result = getUserDisplayName(booking, "user");

      expect(result).toBe("Customer");
    });

    it("should return guest user name when user is null and guestUser exists", () => {
      const booking = createBooking({
        user: null,
        guestUser: {
          name: "Guest User",
          email: "guest@example.com",
          phoneNumber: "9999999999",
        },
      });
      const result = getUserDisplayName(booking, "user");

      expect(result).toBe("Guest User");
    });

    it("should return fleet owner name", () => {
      const booking = createBooking({ car: createCar({ owner: createOwner() }) });
      const result = getUserDisplayName(booking, "owner");

      expect(result).toBe("Fleet Owner");
    });

    it("should return chauffeur name", () => {
      const chauffeur = createChauffeur({ name: "Jane Smith", email: "jane@example.com" });
      const booking = createBooking({ chauffeur });
      const result = getUserDisplayName(booking, "chauffeur");

      expect(result).toBe("Jane Smith");
    });

    it("never falls back to email addresses for customer, owner, or chauffeur", () => {
      const booking = createBooking({
        user: createUser({ name: null, username: null, email: "private@example.com" }),
        guestUser: { name: "", email: "guest@example.com", phoneNumber: "+2348000000000" },
        car: createCar({
          owner: createOwner({ name: null, username: null, email: "owner@example.com" }),
        }),
        chauffeur: createChauffeur({ name: null, email: "driver@example.com" }),
      });

      expect(getUserDisplayName(booking, "user")).toBe("Customer");
      expect(getUserDisplayName(booking, "owner")).toBe("Fleet Owner");
      expect(getUserDisplayName(booking, "chauffeur")).toBe("Chauffeur");
    });

    it("ignores email-like usernames and falls back to Chauffeur when unassigned", () => {
      const booking = createBooking({
        user: createUser({ name: null, username: "user@example.com", email: "user@example.com" }),
        chauffeur: null,
      });

      expect(getUserDisplayName(booking, "user")).toBe("Customer");
      expect(getUserDisplayName(booking, "chauffeur")).toBe("Chauffeur");
    });
  });

  describe("Africa/Lagos timezone formatting", () => {
    it("formats booking and leg times in Africa/Lagos (UTC+1)", () => {
      const start = new Date("2026-10-15T08:00:00.000Z"); // 9:00 AM WAT
      const end = new Date("2026-10-15T20:00:00.000Z"); // 9:00 PM WAT
      const booking = createBooking({
        car: createCar({ owner: createOwner() }),
        startDate: start,
        endDate: end,
      });
      const leg = {
        ...createBookingLeg({
          legDate: start,
          legStartTime: start,
          legEndTime: end,
        }),
        booking,
      };

      const normalisedBooking = normaliseBookingDetails(booking);
      const normalisedLeg = normaliseBookingLegDetails(leg);

      expect(normalisedBooking.startDate).toContain("9:00 AM");
      expect(normalisedBooking.endDate).toContain("9:00 PM");
      expect(normalisedLeg.legStartTime).toContain("9:00 AM");
      expect(normalisedLeg.legEndTime).toContain("9:00 PM");
      expect(formatDate(start)).toMatch(/9:00\s*am/i);
    });
  });

  describe("getCustomerDetails", () => {
    it("should suppress guest email for WhatsApp-only notification preference", () => {
      const booking = createBooking({
        user: null,
        guestUser: {
          name: "WhatsApp Guest",
          email: "whatsapp.2348012345678@tripdly.com",
          phoneNumber: "+2348012345678",
          guestContactSource: "WHATSAPP_AGENT",
          preferredNotificationChannel: "WHATSAPP_ONLY",
        },
      });
      const result = getCustomerDetails(booking);

      expect(result).toEqual({
        email: "",
        name: "WhatsApp Guest",
        phone_number: "+2348012345678",
      });
    });

    it("should suppress guest phone for email-only notification preference", () => {
      const booking = createBooking({
        user: null,
        guestUser: {
          name: "Email Guest",
          email: "email.guest@example.com",
          phoneNumber: "+2348011111111",
          guestContactSource: "WEB_GUEST_FORM",
          preferredNotificationChannel: "EMAIL_ONLY",
        },
      });
      const result = getCustomerDetails(booking);

      expect(result).toEqual({
        email: "email.guest@example.com",
        name: "Email Guest",
        phone_number: "",
      });
    });

    it("should return empty strings when no user data available", () => {
      const booking = createBooking({ user: null, guestUser: null });
      const result = getCustomerDetails(booking);

      expect(result).toEqual({
        email: "",
        name: "",
        phone_number: "",
      });
    });

    it("should handle null user properties gracefully", () => {
      const booking = createBooking({
        user: createUser({ email: "john@example.com", name: null, phoneNumber: null }),
        guestUser: null,
      });

      const result = getCustomerDetails(booking);

      expect(result).toEqual({
        email: "john@example.com",
        name: "",
        phone_number: "",
      });
    });

    it("preserves guest contact details after the booking is claimed", () => {
      const booking = createBooking({
        user: createUser({ email: "guest@example.com", name: null, phoneNumber: null }),
        guestUser: {
          name: "Guest User",
          email: "guest@example.com",
          phoneNumber: "9999999999",
          preferredNotificationChannel: "EMAIL_AND_WHATSAPP",
        },
      });

      expect(getCustomerDetails(booking)).toEqual({
        email: "guest@example.com",
        name: "Guest User",
        phone_number: "9999999999",
      });
    });
  });

  describe("generateBookingReference", () => {
    it("should generate a reference matching the expected format", () => {
      const ref = generateBookingReference();
      expect(ref).toMatch(/^BK-[A-Z0-9]{8}$/);
    });

    it("should generate unique references", () => {
      const ref1 = generateBookingReference();
      const ref2 = generateBookingReference();
      const ref3 = generateBookingReference();

      expect(ref1).not.toBe(ref2);
      expect(ref2).not.toBe(ref3);
      expect(ref3).not.toBe(ref1);
    });

    it("should use only uppercase letters and numbers", () => {
      const ref = generateBookingReference();
      expect(ref.slice(3)).toMatch(/^[0-9A-Z]{8}$/);
    });
  });
});
