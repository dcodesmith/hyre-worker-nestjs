import { Logger } from "@nestjs/common";
import { z } from "zod";
import {
  DEFAULT_META_API_VERSION,
  DEFAULT_META_TEMPLATE_LANGUAGE,
  META_API_VERSION_REGEX,
  META_PHONE_NUMBER_ID_REGEX,
  META_TEMPLATE_LANGUAGE_REGEX,
  WHATSAPP_SUPPORT_NUMBER_CHARS_REGEX,
  WHATSAPP_SUPPORT_NUMBER_DIGITS_REGEX,
} from "../modules/whatsapp/whatsapp.const";

const logger = new Logger("EnvConfig");
const trimToUndefined = (value: unknown) =>
  typeof value === "string" ? value.trim() || undefined : value;
const optionalNonEmptyString = z.preprocess(trimToUndefined, z.string().min(1).optional());
const optionalBooleanFlag = (errorMessage: string) =>
  z.preprocess((val) => {
    if (val === "") return undefined;
    if (typeof val === "string") {
      const normalized = val.trim().toLowerCase();
      if (normalized === "") return undefined;
      if (normalized === "true") return true;
      if (normalized === "false") return false;
    }
    return val;
  }, z.boolean(errorMessage).default(false));
const optionalMetaPhoneNumberId = z.preprocess(
  trimToUndefined,
  z
    .string()
    .regex(META_PHONE_NUMBER_ID_REGEX, "META_WHATSAPP_PHONE_NUMBER_ID must contain only digits")
    .optional(),
);
const optionalWhatsAppSupportNumber = z.preprocess(
  trimToUndefined,
  z
    .string()
    .refine(
      (value) =>
        WHATSAPP_SUPPORT_NUMBER_CHARS_REGEX.test(value) &&
        WHATSAPP_SUPPORT_NUMBER_DIGITS_REGEX.test(value.replaceAll(/\D/g, "")),
      "WHATSAPP_SUPPORT_NUMBER must be an international phone number with country code (e.g. +2349135003350)",
    )
    .optional(),
);
const metaApiVersionSchema = z.preprocess(
  trimToUndefined,
  z
    .string()
    .regex(META_API_VERSION_REGEX, "META_WHATSAPP_API_VERSION must match format v<major>.<minor>")
    .default(DEFAULT_META_API_VERSION),
);
const metaTemplateLanguageSchema = z.preprocess(
  trimToUndefined,
  z
    .string()
    .regex(
      META_TEMPLATE_LANGUAGE_REGEX,
      "META_WHATSAPP_TEMPLATE_LANGUAGE must look like en or en_US",
    )
    .default(DEFAULT_META_TEMPLATE_LANGUAGE),
);
const encryptionKeySchema = z.string().refine((value) => {
  try {
    return /^[A-Za-z0-9+/]{43}=$/.test(value) && Buffer.from(value, "base64").length === 32;
  } catch {
    return false;
  }
}, "VERIFICATION_INTERVENTION_ENCRYPTION_KEY must be a base64-encoded 32-byte key");
const optionalUrl = (protocol: RegExp, error: string) =>
  z.preprocess(
    (value) => (value === "" ? undefined : value),
    z
      .url({
        protocol,
        error,
      })
      .optional(),
  );
const optionalOtlpHttpUrl = optionalUrl(/^https?$/, "OTLP endpoint must use http:// or https://");
const LOCAL_WEB_ORIGIN_ERROR =
  "LOCAL_WEB_ORIGINS entries must be exact http://localhost or http://127.0.0.1 origins";

function localWebOrigin(value: string): string | null {
  if (/[*@?#]/.test(value)) return null;

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }

  if (url.protocol !== "http:") return null;
  if (url.hostname !== "localhost" && url.hostname !== "127.0.0.1") return null;
  if (url.username !== "" || url.password !== "") return null;
  if (url.pathname !== "/" && url.pathname !== "") return null;
  if (url.search !== "" || url.hash !== "") return null;

  return url.origin;
}

const localWebOriginSchema = z
  .string()
  .refine((value) => localWebOrigin(value) !== null, { error: LOCAL_WEB_ORIGIN_ERROR })
  .transform((value) => localWebOrigin(value) ?? value);
const optionalSentryDsn = optionalUrl(/^https?$/, "SENTRY_DSN must use http:// or https://");
const optionalAppReviewEmail = z.preprocess((value) => {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed.toLowerCase();
}, z.email("APP_REVIEW_EMAIL must be a valid email").optional());
const optionalAppReviewOtp = z.preprocess(
  (value) => {
    if (typeof value !== "string") return value;
    const trimmed = value.trim();
    return trimmed === "" ? undefined : trimmed;
  },
  z
    .string()
    .regex(/^\d{6}$/, "APP_REVIEW_OTP must be a 6-digit numeric code")
    .optional(),
);

type EnvIssueContext = {
  addIssue(issue: { code: "custom"; path: string[]; message: string }): void;
};

function requireEnvKeys(
  env: Record<string, unknown>,
  ctx: EnvIssueContext,
  keys: readonly string[],
  reason: string,
): void {
  for (const key of keys) {
    if (typeof env[key] !== "string" || env[key].length === 0) {
      ctx.addIssue({
        code: "custom",
        path: [key],
        message: `${key} is required ${reason}`,
      });
    }
  }
}

function validateStorageConfiguration(env: Record<string, unknown>, ctx: EnvIssueContext): void {
  if (env.APP_ENV === "preview") {
    requireEnvKeys(env, ctx, ["STORAGE_WRITE_PREFIX"], "for isolated R2 preview writes");
    return;
  }

  if (env.STORAGE_WRITE_PREFIX) {
    ctx.addIssue({
      code: "custom",
      path: ["STORAGE_WRITE_PREFIX"],
      message: "STORAGE_WRITE_PREFIX is only allowed when APP_ENV=preview",
    });
  }
}

function validateProductionConfiguration(env: Record<string, unknown>, ctx: EnvIssueContext): void {
  if (env.NODE_ENV !== "production") {
    return;
  }

  if (!env.OPERATIONS_EMAIL) {
    ctx.addIssue({
      code: "custom",
      path: ["OPERATIONS_EMAIL"],
      message: "OPERATIONS_EMAIL is required in production",
    });
  }

  if (env.APP_ENV === "production") {
    requireEnvKeys(
      env,
      ctx,
      ["META_WHATSAPP_ACCESS_TOKEN", "META_WHATSAPP_PHONE_NUMBER_ID"],
      "for Meta WhatsApp Cloud API in production",
    );
  }
}

export const envSchema = z
  .object({
    NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
    DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
    REDIS_URL: z.url("REDIS_URL must be a valid URL").refine(
      (value) => {
        const protocol = new URL(value).protocol;
        return protocol === "redis:" || protocol === "rediss:";
      },
      { error: "REDIS_URL must use redis:// or rediss://" },
    ),

    EMAIL_PROVIDER: z.enum(["resend", "smtp"]).optional(),
    EMAIL_FROM: z.email("EMAIL_FROM must be a valid email").optional(),
    OPERATIONS_EMAIL: z.email("OPERATIONS_EMAIL must be a valid email").optional(),
    RESEND_API_KEY: z.string().min(1, "RESEND_API_KEY is required").optional(),
    RESEND_FROM_EMAIL: z.email("RESEND_FROM_EMAIL must be a valid email").optional(),
    SMTP_HOST: z.string().default("127.0.0.1"),
    SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(1025),
    SMTP_SECURE: optionalBooleanFlag("SMTP_SECURE must be a boolean or 'true'/'false'"),
    SMTP_USER: z.string().min(1).optional(),
    SMTP_PASS: z.string().min(1).optional(),

    APP_NAME: z.string().min(1, "APP_NAME is required"),
    WEBSITE_URL: z.url({
      protocol: /^https?$/,
      error: "WEBSITE_URL must use http:// or https://",
    }),
    APP_ENV: z.enum(["preview", "development", "production"]).default("development"),
    DEPLOYMENT_COMMIT: z
      .union([
        z.literal("local"),
        z.string().regex(/^[0-9a-f]{40}$/i, "DEPLOYMENT_COMMIT must be a full git SHA"),
      ])
      .default("local"),
    DEPLOYMENT_VERSION: z.string().min(1).max(128).default("local"),
    OTEL_EXPORTER_OTLP_ENDPOINT: optionalOtlpHttpUrl,
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: optionalOtlpHttpUrl,
    OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: optionalOtlpHttpUrl,
    OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: optionalOtlpHttpUrl,
    OTEL_EXPORTER_OTLP_HEADERS: optionalNonEmptyString,
    OTEL_SERVICE_NAME: optionalNonEmptyString,
    SLOW_QUERY_THRESHOLD_MS: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z.coerce.number().int().positive().max(60_000).optional(),
    ),
    SENTRY_DSN: optionalSentryDsn,
    GRAFANA_TRACES_BASE_URL: optionalUrl(/^https$/, "GRAFANA_TRACES_BASE_URL must use https://"),
    PORT: z.coerce.number().default(3000),
    HOST: z.string().default("0.0.0.0"),
    TZ: z
      .string()
      .default("Africa/Lagos")
      .refine(
        (tz) => {
          try {
            Intl.DateTimeFormat(undefined, { timeZone: tz });
            return true;
          } catch {
            return false;
          }
        },
        {
          error: "TIMEZONE must be a valid IANA timezone (e.g., Africa/Lagos, America/New_York)",
        },
      ),
    BOOKING_MODIFICATION_CUTOFF_HOURS: z.coerce.number().int().positive().default(12),

    // Twilio Verify (SMS OTP only)
    TWILIO_ACCOUNT_SID: z.string().min(1, "TWILIO_ACCOUNT_SID is required"),
    TWILIO_AUTH_TOKEN: z.string().min(1, "TWILIO_AUTH_TOKEN is required"),
    TWILIO_VERIFY_SERVICE_SID: z.string().min(1, "TWILIO_VERIFY_SERVICE_SID is required"),

    // Meta WhatsApp Cloud API
    META_WHATSAPP_ACCESS_TOKEN: optionalNonEmptyString,
    META_WHATSAPP_PHONE_NUMBER_ID: optionalMetaPhoneNumberId,
    META_WHATSAPP_APP_SECRET: optionalNonEmptyString,
    META_WHATSAPP_VERIFY_TOKEN: optionalNonEmptyString,
    META_WHATSAPP_API_VERSION: metaApiVersionSchema,
    META_WHATSAPP_TEMPLATE_LANGUAGE: metaTemplateLanguageSchema,
    WHATSAPP_BUSINESS_NUMBER: optionalNonEmptyString,
    WHATSAPP_SUPPORT_NUMBER: optionalWhatsAppSupportNumber,
    WHATSAPP_BOOKING_AGENT_ENABLED: optionalBooleanFlag(
      "WHATSAPP_BOOKING_AGENT_ENABLED must be a boolean or 'true'/'false'",
    ),

    FLUTTERWAVE_SECRET_KEY: z.string().min(1, "FLUTTERWAVE_SECRET_KEY is required"),
    FLUTTERWAVE_PUBLIC_KEY: z.string().min(1, "FLUTTERWAVE_PUBLIC_KEY is required"),
    FLUTTERWAVE_BASE_URL: z.url("FLUTTERWAVE_BASE_URL must be a valid URL"),
    FLUTTERWAVE_WEBHOOK_SECRET: z.string().min(1, "FLUTTERWAVE_WEBHOOK_SECRET is required"),
    FLUTTERWAVE_WEBHOOK_URL: z.url("FLUTTERWAVE_WEBHOOK_URL must be a valid URL"),

    PREMBLY_API_KEY: z.string().min(1, "PREMBLY_API_KEY is required"),
    PREMBLY_APP_ID: optionalNonEmptyString,
    PREMBLY_BASE_URL: z
      .url("PREMBLY_BASE_URL must be a valid URL")
      .default("https://api.prembly.com"),
    REGCHECK_USERNAME: z.string().min(1, "REGCHECK_USERNAME is required"),

    MONO_SECRET_KEY: z.string().min(1, "MONO_SECRET_KEY is required"),
    MONO_BASE_URL: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z.url("MONO_BASE_URL must be a valid URL").default("https://api.withmono.com"),
    ),

    HMAC_KEY: z.string().min(1, "HMAC_KEY is required"),
    VERIFICATION_INTERVENTION_ENCRYPTION_KEY: encryptionKeySchema,

    ENABLE_MANUAL_TRIGGERS: z
      .union([z.boolean(), z.string()])
      .transform((val) => {
        if (typeof val === "boolean") return val;
        return val.toLowerCase() === "true";
      })
      .default(false),

    API_KEY: z.string().min(8, "API_KEY must be at least 8 characters").optional(),

    BULL_BOARD_USERNAME: z.string().min(1).optional(),
    BULL_BOARD_PASSWORD: z
      .string()
      .min(8, "BULL_BOARD_PASSWORD must be at least 8 characters")
      .optional(),

    // FlightAware configuration (for airport pickup flight validation)
    FLIGHTAWARE_API_KEY: z.string().min(1, "FLIGHTAWARE_API_KEY is required"),
    FLIGHTAWARE_WEBHOOK_SECRET: z.string().min(1, "FLIGHTAWARE_WEBHOOK_SECRET is required"),
    DEFAULT_DESTINATION_CODE: z.string().min(1).default("DNMM"),

    // Google Maps configuration (for drive time calculations)
    GOOGLE_DISTANCE_MATRIX_API_KEY: z.string().min(1, "GOOGLE_DISTANCE_MATRIX_API_KEY is required"),
    OPENAI_API_KEY: z.string().min(1, "OPENAI_API_KEY is required"),
    EXPO_ACCESS_TOKEN: z.string().min(1, "EXPO_ACCESS_TOKEN must not be empty").optional(),

    // Auth configuration (optional - only required when AuthModule is used)
    SESSION_SECRET: z.string().min(32, "SESSION_SECRET must be at least 32 characters"),
    EDGE_CLIENT_SECRET: z
      .string()
      .min(16, "EDGE_CLIENT_SECRET must be at least 16 characters")
      .optional(),
    AUTH_BASE_URL: z.url("AUTH_BASE_URL must be a valid URL"),
    TRUSTED_ORIGINS: z
      .string()
      .min(1, "TRUSTED_ORIGINS is required")
      .transform((val) =>
        val
          .split(",")
          .map((origin) => origin.trim())
          .filter(Boolean),
      )
      .pipe(
        z
          .array(z.url("Each TRUSTED_ORIGIN must be a valid URL"))
          .min(1, "At least one valid TRUSTED_ORIGIN is required"),
      ),
    LOCAL_WEB_ORIGINS: z
      .string()
      .default("")
      .transform((value) =>
        value
          .split(",")
          .map((origin) => origin.trim())
          .filter(Boolean),
      )
      .pipe(z.array(localWebOriginSchema).transform((origins) => [...new Set(origins)])),
    SENDER_NAME: z.string().min(2, "SENDER_NAME is required"),
    APP_REVIEW_EMAIL: optionalAppReviewEmail,
    APP_REVIEW_OTP: optionalAppReviewOtp,

    // Cloudflare R2 object storage
    R2_ACCOUNT_ID: z.string().min(1, "R2_ACCOUNT_ID is required"),
    R2_ACCESS_KEY_ID: z.string().min(1, "R2_ACCESS_KEY_ID is required"),
    R2_SECRET_ACCESS_KEY: z.string().min(1, "R2_SECRET_ACCESS_KEY is required"),
    R2_IMAGES_BUCKET_NAME: z.string().min(1, "R2_IMAGES_BUCKET_NAME is required"),
    R2_DOCS_BUCKET_NAME: z.string().min(1, "R2_DOCS_BUCKET_NAME is required"),
    STORAGE_WRITE_PREFIX: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z
        .string()
        .regex(/^previews\/pr-[1-9][0-9]*$/, "STORAGE_WRITE_PREFIX must use previews/pr-<number>")
        .optional(),
    ),
    ASSET_PUBLIC_BASE_URL: z.url("ASSET_PUBLIC_BASE_URL must be a valid URL"),
    DOCUMENT_PROXY_ALLOWED_ORIGINS: z
      .string()
      .default("")
      .transform((value) =>
        value
          .split(",")
          .map((origin) => origin.trim())
          .filter(Boolean),
      )
      .pipe(
        z
          .array(z.url("DOCUMENT_PROXY_ALLOWED_ORIGINS entries must be valid URLs"))
          .transform((urls) => [...new Set(urls.map((entry) => new URL(entry).origin))]),
      ),

    // Booking agent configuration
    BOOKING_AGENT_HISTORY_LIMIT: z.coerce.number().int().min(1).max(50).default(10),
  })
  .superRefine((env, ctx) => {
    const hasUsername = typeof env.BULL_BOARD_USERNAME === "string";
    const hasPassword = typeof env.BULL_BOARD_PASSWORD === "string";
    const hasSmtpUser = typeof env.SMTP_USER === "string";
    const hasSmtpPass = typeof env.SMTP_PASS === "string";
    const hasAppReviewEmail = typeof env.APP_REVIEW_EMAIL === "string";
    const hasAppReviewOtp = typeof env.APP_REVIEW_OTP === "string";
    const provider = env.EMAIL_PROVIDER ?? (env.NODE_ENV === "production" ? "resend" : "smtp");

    if (hasUsername !== hasPassword) {
      ctx.addIssue({
        code: "custom",
        path: hasUsername ? ["BULL_BOARD_PASSWORD"] : ["BULL_BOARD_USERNAME"],
        message:
          "BULL_BOARD_USERNAME and BULL_BOARD_PASSWORD must be provided together or both omitted",
      });
    }

    if (hasSmtpUser !== hasSmtpPass) {
      ctx.addIssue({
        code: "custom",
        path: hasSmtpUser ? ["SMTP_PASS"] : ["SMTP_USER"],
        message: "SMTP_USER and SMTP_PASS must be provided together or both omitted",
      });
    }

    const hasMetaToken = typeof env.META_WHATSAPP_ACCESS_TOKEN === "string";
    const hasMetaPhoneId = typeof env.META_WHATSAPP_PHONE_NUMBER_ID === "string";
    if (hasMetaToken !== hasMetaPhoneId) {
      ctx.addIssue({
        code: "custom",
        path: hasMetaToken ? ["META_WHATSAPP_PHONE_NUMBER_ID"] : ["META_WHATSAPP_ACCESS_TOKEN"],
        message:
          "META_WHATSAPP_ACCESS_TOKEN and META_WHATSAPP_PHONE_NUMBER_ID must be provided together or both omitted",
      });
    }

    const hasMetaAppSecret = typeof env.META_WHATSAPP_APP_SECRET === "string";
    const hasMetaVerifyToken = typeof env.META_WHATSAPP_VERIFY_TOKEN === "string";
    if (hasMetaAppSecret !== hasMetaVerifyToken) {
      ctx.addIssue({
        code: "custom",
        path: hasMetaAppSecret ? ["META_WHATSAPP_VERIFY_TOKEN"] : ["META_WHATSAPP_APP_SECRET"],
        message:
          "META_WHATSAPP_APP_SECRET and META_WHATSAPP_VERIFY_TOKEN must be provided together or both omitted",
      });
    }

    if (env.WHATSAPP_BOOKING_AGENT_ENABLED) {
      requireEnvKeys(
        env,
        ctx,
        [
          "META_WHATSAPP_ACCESS_TOKEN",
          "META_WHATSAPP_PHONE_NUMBER_ID",
          "META_WHATSAPP_APP_SECRET",
          "META_WHATSAPP_VERIFY_TOKEN",
        ],
        "when WHATSAPP_BOOKING_AGENT_ENABLED=true",
      );
    }

    if (hasAppReviewEmail !== hasAppReviewOtp) {
      ctx.addIssue({
        code: "custom",
        path: hasAppReviewEmail ? ["APP_REVIEW_OTP"] : ["APP_REVIEW_EMAIL"],
        message: "APP_REVIEW_EMAIL and APP_REVIEW_OTP must be provided together or both omitted",
      });
    }

    if (provider === "resend") {
      if (!env.RESEND_API_KEY) {
        ctx.addIssue({
          code: "custom",
          path: ["RESEND_API_KEY"],
          message: "RESEND_API_KEY is required when EMAIL_PROVIDER=resend",
        });
      }

      if (!env.EMAIL_FROM && !env.RESEND_FROM_EMAIL) {
        ctx.addIssue({
          code: "custom",
          path: ["EMAIL_FROM"],
          message: "EMAIL_FROM or RESEND_FROM_EMAIL must be provided when EMAIL_PROVIDER=resend",
        });
      }
    }

    validateStorageConfiguration(env, ctx);
    validateProductionConfiguration(env, ctx);
  });

export type EnvConfig = z.infer<typeof envSchema>;

export function validateEnvironment(config: Record<string, unknown>): EnvConfig {
  const result = envSchema.safeParse(config);

  if (!result.success) {
    const errors = result.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join(", ");

    throw new Error(`Invalid environment configuration. Please check your .env file. ${errors}`);
  }

  logger.log("Environment variables validated successfully");
  return result.data;
}
