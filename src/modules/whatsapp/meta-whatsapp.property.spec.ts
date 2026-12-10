import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { maskPhone } from "../../shared/helper";
import { toOrderedBodyParameters } from "../notification/whatsapp.service";
import { normalizeMetaRecipientPhone, sanitizeMetaTemplateParameter } from "./meta-whatsapp.client";
import { META_TEMPLATE_PARAMETER_MAX_CHARS } from "./whatsapp.const";
import { MetaWhatsAppApiError } from "./whatsapp.error";

describe("Meta WhatsApp transactional property & fuzz invariants", () => {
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

          // Dropping any single slot must fail as non-retryable 400
          const missingOne = { ...variables };
          delete missingOne[String(values.length)];
          expect(() => toOrderedBodyParameters(missingOne, values.length, "test_template")).toThrow(
            MetaWhatsAppApiError,
          );

          // Adding an unexpected slot must also fail as non-retryable 400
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
});
