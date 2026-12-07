import { z } from "zod";
import { e164PhoneNumberSchema } from "../../common/validation/phone-number";
import { optionalDriversLicenseNumberSchema } from "../../shared/drivers-license-number";

const multipartBooleanSchema = z
  .union([z.boolean(), z.enum(["true", "false"])])
  .transform((value) => value === true || value === "true");

const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const MIN_VERIFICATION_AGE_YEARS = 18;
const MAX_VERIFICATION_AGE_YEARS = 120;

function parseIsoCalendarDate(value: string): { year: number; month: number; day: number } | null {
  if (!ISO_DATE_PATTERN.test(value)) return null;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day };
}

function ageInUtcYears(
  birthDate: { year: number; month: number; day: number },
  now = new Date(),
): number {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth() + 1;
  const day = now.getUTCDate();
  let age = year - birthDate.year;
  if (month < birthDate.month || (month === birthDate.month && day < birthDate.day)) {
    age -= 1;
  }
  return age;
}

const ninSchema = z
  .string()
  .trim()
  .regex(/^\d{11}$/, "NIN must contain exactly 11 digits");

const dateOfBirthSchema = z
  .string()
  .trim()
  .regex(ISO_DATE_PATTERN, "Date of birth must be in YYYY-MM-DD format")
  .superRefine((value, context) => {
    const parsed = parseIsoCalendarDate(value);
    if (!parsed) {
      context.addIssue({
        code: "custom",
        message: "Enter a valid date of birth",
      });
      return;
    }
    const age = ageInUtcYears(parsed);
    if (age < 0 || age > MAX_VERIFICATION_AGE_YEARS) {
      context.addIssue({
        code: "custom",
        message: "Enter a valid date of birth",
      });
      return;
    }
    if (age < MIN_VERIFICATION_AGE_YEARS) {
      context.addIssue({
        code: "custom",
        message: `You must be at least ${MIN_VERIFICATION_AGE_YEARS} years old`,
      });
    }
  });

export const payoutVerificationSchema = z.object({
  bankName: z.string().trim().min(2).max(100),
  bankCode: z
    .string()
    .trim()
    .regex(/^\d{2,6}$/, "Bank code must contain 2 to 6 digits"),
  accountNumber: z
    .string()
    .trim()
    .regex(/^\d{10}$/, "Account number must contain exactly 10 digits"),
});

const individualIdentityVerificationSchema = z.object({
  accountType: z.literal("INDIVIDUAL"),
  nin: ninSchema,
  dateOfBirth: dateOfBirthSchema,
});

const businessIdentityVerificationSchema = z.object({
  accountType: z.literal("BUSINESS"),
  nin: ninSchema,
  dateOfBirth: dateOfBirthSchema,
  businessName: z.string().trim().min(2).max(200),
  registrationNumber: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9-]{2,30}$/),
  registrationType: z.enum(["RC", "BN", "IT", "LP", "LLP"]),
});

export const accountIdentityVerificationSchema = z.discriminatedUnion("accountType", [
  individualIdentityVerificationSchema,
  businessIdentityVerificationSchema,
]);

const drivingCredentialsShape = {
  isOwnerDriver: multipartBooleanSchema,
  driversLicenseNumber: optionalDriversLicenseNumberSchema,
};

function validateDrivingCredentials(
  input: { isOwnerDriver?: boolean; driversLicenseNumber?: string },
  context: z.RefinementCtx,
) {
  if (input.isOwnerDriver && input.driversLicenseNumber === undefined) {
    context.addIssue({
      code: "custom",
      path: ["driversLicenseNumber"],
      message: "Driver's licence number is required for owner-drivers",
    });
  }
  if (!input.isOwnerDriver && input.driversLicenseNumber) {
    context.addIssue({
      code: "custom",
      path: ["driversLicenseNumber"],
      message: "Driver's licence number is only accepted for owner-drivers",
    });
  }
}

export const drivingCredentialsSchema = z
  .object(drivingCredentialsShape)
  .superRefine(validateDrivingCredentials);

export const createAccountVerificationSchema = z
  .discriminatedUnion("accountType", [
    individualIdentityVerificationSchema.extend({
      ...payoutVerificationSchema.shape,
      ...drivingCredentialsShape,
    }),
    businessIdentityVerificationSchema.extend({
      ...payoutVerificationSchema.shape,
      ...drivingCredentialsShape,
    }),
  ])
  .superRefine(validateDrivingCredentials);

export const sendPhoneVerificationSchema = z.object({
  phoneNumber: e164PhoneNumberSchema,
});

export const checkPhoneVerificationSchema = sendPhoneVerificationSchema.extend({
  code: z
    .string()
    .trim()
    .regex(/^\d{4,10}$/, "Verification code must contain 4 to 10 digits"),
});

export type CreateAccountVerificationDto = z.infer<typeof createAccountVerificationSchema>;
export type AccountIdentityVerificationDto = z.infer<typeof accountIdentityVerificationSchema>;
export type PayoutVerificationDto = z.infer<typeof payoutVerificationSchema>;
export type DrivingCredentialsDto = z.infer<typeof drivingCredentialsSchema>;
export type SendPhoneVerificationDto = z.infer<typeof sendPhoneVerificationSchema>;
export type CheckPhoneVerificationDto = z.infer<typeof checkPhoneVerificationSchema>;

export interface UploadedAccountDocument {
  originalname: string;
  mimetype: string;
  size: number;
  buffer: Buffer;
}

export interface AccountDocumentUploadFields {
  driversLicense?: UploadedAccountDocument[];
  lasdri?: UploadedAccountDocument[];
  selfie?: UploadedAccountDocument[];
}
