import { describe, expect, it } from "vitest";
import { envSchema } from "./env.config";

const productionEnv = {
  NODE_ENV: "production",
  DATABASE_URL: "postgresql://user:password@localhost:5432/hyre",
  REDIS_URL: "redis://localhost:6379",
  EMAIL_PROVIDER: "smtp",
  APP_NAME: "Hyre",
  WEBSITE_URL: "https://tripdly.com",
  TWILIO_ACCOUNT_SID: "AC123",
  TWILIO_AUTH_TOKEN: "token",
  TWILIO_VERIFY_SERVICE_SID: "VA123",
  FLUTTERWAVE_SECRET_KEY: "secret",
  FLUTTERWAVE_PUBLIC_KEY: "public",
  FLUTTERWAVE_BASE_URL: "https://api.flutterwave.com",
  FLUTTERWAVE_WEBHOOK_SECRET: "webhook-secret",
  FLUTTERWAVE_WEBHOOK_URL: "https://example.com/webhooks/flutterwave",
  PREMBLY_API_KEY: "prembly-key",
  REGCHECK_USERNAME: "regcheck-user",
  MONO_SECRET_KEY: "mono-secret-key",
  HMAC_KEY: "hmac-key",
  VERIFICATION_INTERVENTION_ENCRYPTION_KEY: "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=",
  FLIGHTAWARE_API_KEY: "flightaware-key",
  FLIGHTAWARE_WEBHOOK_SECRET: "flightaware-secret",
  GOOGLE_DISTANCE_MATRIX_API_KEY: "google-key",
  OPENAI_API_KEY: "openai-key",
  SESSION_SECRET: "12345678901234567890123456789012",
  AUTH_BASE_URL: "https://example.com",
  TRUSTED_ORIGINS: "https://example.com",
  SENDER_NAME: "Hyre",
  R2_ACCOUNT_ID: "ea5151b6637ce5379c9fea75e7e52aaa",
  R2_ACCESS_KEY_ID: "r2-access-key",
  R2_SECRET_ACCESS_KEY: "r2-secret-key",
  R2_IMAGES_BUCKET_NAME: "hyre-assets-images-development",
  R2_DOCS_BUCKET_NAME: "hyre-assets-docs-development",
  ASSET_PUBLIC_BASE_URL: "https://images-dev.tripdly.com",
} as const;

describe("envSchema operations email", () => {
  it("requires an operations email in production", () => {
    const result = envSchema.safeParse(productionEnv);

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["OPERATIONS_EMAIL"],
            message: "OPERATIONS_EMAIL is required in production",
          }),
        ]),
      );
    }
  });

  it("accepts a valid production operations email without Meta secrets on non-production APP_ENV", () => {
    expect(
      envSchema.safeParse({
        ...productionEnv,
        OPERATIONS_EMAIL: "operations@example.com",
      }).success,
    ).toBe(true);
  });

  it("requires Meta WhatsApp Cloud API credentials when APP_ENV is production", () => {
    const result = envSchema.safeParse({
      ...productionEnv,
      APP_ENV: "production",
      OPERATIONS_EMAIL: "operations@example.com",
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["META_WHATSAPP_ACCESS_TOKEN"],
            message:
              "META_WHATSAPP_ACCESS_TOKEN is required for Meta WhatsApp Cloud API in production",
          }),
          expect.objectContaining({
            path: ["META_WHATSAPP_PHONE_NUMBER_ID"],
            message:
              "META_WHATSAPP_PHONE_NUMBER_ID is required for Meta WhatsApp Cloud API in production",
          }),
        ]),
      );
    }
  });

  it("requires Meta WhatsApp access token and phone number ID together", () => {
    const tokenOnly = envSchema.safeParse({
      ...productionEnv,
      OPERATIONS_EMAIL: "operations@example.com",
      META_WHATSAPP_ACCESS_TOKEN: "meta-token",
    });
    expect(tokenOnly.success).toBe(false);

    const invalidPhoneId = envSchema.safeParse({
      ...productionEnv,
      OPERATIONS_EMAIL: "operations@example.com",
      META_WHATSAPP_ACCESS_TOKEN: "meta-token",
      META_WHATSAPP_PHONE_NUMBER_ID: "+2348012345678",
    });
    expect(invalidPhoneId.success).toBe(false);

    const validPair = envSchema.parse({
      ...productionEnv,
      APP_ENV: "production",
      OPERATIONS_EMAIL: "operations@example.com",
      META_WHATSAPP_ACCESS_TOKEN: "meta-token",
      META_WHATSAPP_PHONE_NUMBER_ID: "109876543210",
    });
    expect(validPair.META_WHATSAPP_API_VERSION).toBe("v22.0");
    expect(validPair.META_WHATSAPP_TEMPLATE_LANGUAGE).toBe("en");
    expect(validPair.WHATSAPP_BOOKING_AGENT_ENABLED).toBe(false);
  });

  it("requires META_WHATSAPP_APP_SECRET and META_WHATSAPP_VERIFY_TOKEN together and when booking agent is enabled", () => {
    const partialSecretOnly = envSchema.safeParse({
      ...productionEnv,
      OPERATIONS_EMAIL: "operations@example.com",
      META_WHATSAPP_APP_SECRET: "app-secret-value",
    });
    expect(partialSecretOnly.success).toBe(false);

    const enabledWithoutWebhookSecrets = envSchema.safeParse({
      ...productionEnv,
      OPERATIONS_EMAIL: "operations@example.com",
      WHATSAPP_BOOKING_AGENT_ENABLED: "true",
    });
    expect(enabledWithoutWebhookSecrets.success).toBe(false);

    const enabledWithFullMetaConfig = envSchema.parse({
      ...productionEnv,
      OPERATIONS_EMAIL: "operations@example.com",
      WHATSAPP_BOOKING_AGENT_ENABLED: "true",
      META_WHATSAPP_ACCESS_TOKEN: "meta-token",
      META_WHATSAPP_PHONE_NUMBER_ID: "109876543210",
      META_WHATSAPP_APP_SECRET: "app-secret-value",
      META_WHATSAPP_VERIFY_TOKEN: "verify-token-value",
    });
    expect(enabledWithFullMetaConfig.WHATSAPP_BOOKING_AGENT_ENABLED).toBe(true);
    expect(enabledWithFullMetaConfig.META_WHATSAPP_APP_SECRET).toBe("app-secret-value");
    expect(enabledWithFullMetaConfig.META_WHATSAPP_VERIFY_TOKEN).toBe("verify-token-value");
  });

  it("validates optional WHATSAPP_SUPPORT_NUMBER as an international phone number", () => {
    const validFormatted = envSchema.parse({
      ...productionEnv,
      OPERATIONS_EMAIL: "operations@example.com",
      WHATSAPP_SUPPORT_NUMBER: "+234 913 500 3350",
    });
    expect(validFormatted.WHATSAPP_SUPPORT_NUMBER).toBe("+234 913 500 3350");

    const emptyTreatedAsUnset = envSchema.parse({
      ...productionEnv,
      OPERATIONS_EMAIL: "operations@example.com",
      WHATSAPP_SUPPORT_NUMBER: "   ",
    });
    expect(emptyTreatedAsUnset.WHATSAPP_SUPPORT_NUMBER).toBeUndefined();

    for (const invalid of ["abc", "09135003350", "+12345", "+1234567890123456"]) {
      expect(
        envSchema.safeParse({
          ...productionEnv,
          OPERATIONS_EMAIL: "operations@example.com",
          WHATSAPP_SUPPORT_NUMBER: invalid,
        }).success,
      ).toBe(false);
    }
  });
});

describe("envSchema booking modification cutoff", () => {
  it("defaults to 12 hours", () => {
    const result = envSchema.parse({
      ...productionEnv,
      OPERATIONS_EMAIL: "operations@example.com",
    });

    expect(result.BOOKING_MODIFICATION_CUTOFF_HOURS).toBe(12);
  });

  it("accepts a positive integer override", () => {
    const result = envSchema.parse({
      ...productionEnv,
      OPERATIONS_EMAIL: "operations@example.com",
      BOOKING_MODIFICATION_CUTOFF_HOURS: "24",
    });

    expect(result.BOOKING_MODIFICATION_CUTOFF_HOURS).toBe(24);
  });
});

describe("envSchema storage", () => {
  const r2Env = {
    ...productionEnv,
    OPERATIONS_EMAIL: "operations@example.com",
  };

  it("requires R2 credentials", () => {
    const result = envSchema.safeParse({
      ...r2Env,
      R2_ACCESS_KEY_ID: undefined,
      R2_DOCS_BUCKET_NAME: undefined,
      ASSET_PUBLIC_BASE_URL: undefined,
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: ["R2_ACCESS_KEY_ID"] }),
          expect.objectContaining({ path: ["R2_DOCS_BUCKET_NAME"] }),
          expect.objectContaining({ path: ["ASSET_PUBLIC_BASE_URL"] }),
        ]),
      );
    }
  });

  it("accepts R2 configuration", () => {
    const result = envSchema.safeParse(r2Env);

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.R2_IMAGES_BUCKET_NAME).toBe("hyre-assets-images-development");
      expect(result.data.R2_DOCS_BUCKET_NAME).toBe("hyre-assets-docs-development");
      expect(result.data.ASSET_PUBLIC_BASE_URL).toBe("https://images-dev.tripdly.com");
    }
  });

  it("accepts a safe preview write prefix for isolated R2 writes", () => {
    const result = envSchema.safeParse({
      ...r2Env,
      APP_ENV: "preview",
      STORAGE_WRITE_PREFIX: "previews/pr-185",
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.STORAGE_WRITE_PREFIX).toBe("previews/pr-185");
    }
  });

  it.each([
    "previews/pr-0",
    "previews/pr-01",
    "previews/pr-1/",
    "previews/pr-1/../x",
    "../previews/pr-1",
    "previews/../pr-1",
    "previews/pr-1/extra",
    "previews/PR-1",
  ])("rejects unsafe or malformed write prefix %s", (prefix) => {
    const result = envSchema.safeParse({
      ...r2Env,
      APP_ENV: "preview",
      STORAGE_WRITE_PREFIX: prefix,
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["STORAGE_WRITE_PREFIX"],
            message: "STORAGE_WRITE_PREFIX must use previews/pr-<number>",
          }),
        ]),
      );
    }
  });

  it("requires a write prefix when APP_ENV is preview", () => {
    const result = envSchema.safeParse({
      ...r2Env,
      APP_ENV: "preview",
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["STORAGE_WRITE_PREFIX"],
            message: "STORAGE_WRITE_PREFIX is required for isolated R2 preview writes",
          }),
        ]),
      );
    }
  });

  it("rejects a write prefix outside preview", () => {
    const result = envSchema.safeParse({
      ...r2Env,
      STORAGE_WRITE_PREFIX: "previews/pr-1",
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["STORAGE_WRITE_PREFIX"],
            message: "STORAGE_WRITE_PREFIX is only allowed when APP_ENV=preview",
          }),
        ]),
      );
    }
  });
});

describe("envSchema MONO_BASE_URL", () => {
  const baseEnv = {
    ...productionEnv,
    OPERATIONS_EMAIL: "operations@example.com",
  };

  it("defaults to the Mono API origin", () => {
    const result = envSchema.parse(baseEnv);

    expect(result.MONO_BASE_URL).toBe("https://api.withmono.com");
  });

  it("treats a blank MONO_BASE_URL as the default origin", () => {
    const result = envSchema.parse({
      ...baseEnv,
      MONO_BASE_URL: "",
    });

    expect(result.MONO_BASE_URL).toBe("https://api.withmono.com");
  });
});

describe("envSchema WEBSITE_URL", () => {
  it.each(["not-a-url", "javascript:alert(1)", "data:text/html,test"])(
    "rejects non-HTTP website URL %s",
    (websiteUrl) => {
      const result = envSchema.safeParse({
        ...productionEnv,
        OPERATIONS_EMAIL: "operations@example.com",
        WEBSITE_URL: websiteUrl,
      });

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              path: ["WEBSITE_URL"],
              message: "WEBSITE_URL must use http:// or https://",
            }),
          ]),
        );
      }
    },
  );
});

describe("envSchema LOCAL_WEB_ORIGINS", () => {
  const validEnv = {
    ...productionEnv,
    OPERATIONS_EMAIL: "operations@example.com",
  };

  it("defaults to an empty list", () => {
    expect(envSchema.parse(validEnv).LOCAL_WEB_ORIGINS).toEqual([]);
    expect(envSchema.parse({ ...validEnv, LOCAL_WEB_ORIGINS: "" }).LOCAL_WEB_ORIGINS).toEqual([]);
  });

  it("normalizes and dedupes exact localhost and loopback origins", () => {
    const result = envSchema.parse({
      ...validEnv,
      LOCAL_WEB_ORIGINS: "HTTP://LocalHost:5173/, http://localhost:5173, http://127.0.0.1:5173/",
    });

    expect(result.LOCAL_WEB_ORIGINS).toEqual(["http://localhost:5173", "http://127.0.0.1:5173"]);
  });

  it.each([
    "https://localhost:5173",
    "http://evil.com",
    "http://localhost:5173/login",
    "http://user:pass@localhost:5173",
    "http://@localhost:5173",
    "http://localhost:5173?x=1",
    "http://localhost:5173?",
    "http://localhost:5173#frag",
    "http://localhost:*",
    "http://localhost:5173,http://evil.com",
  ])("rejects %s", (localWebOrigins) => {
    const result = envSchema.safeParse({
      ...validEnv,
      LOCAL_WEB_ORIGINS: localWebOrigins,
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            message:
              "LOCAL_WEB_ORIGINS entries must be exact http://localhost or http://127.0.0.1 origins",
          }),
        ]),
      );
    }
  });
});

describe("envSchema APP_ENV", () => {
  it("defaults to development", () => {
    const result = envSchema.parse({
      ...productionEnv,
      OPERATIONS_EMAIL: "operations@example.com",
    });

    expect(result.APP_ENV).toBe("development");
  });

  it("accepts preview", () => {
    const result = envSchema.parse({
      ...productionEnv,
      OPERATIONS_EMAIL: "operations@example.com",
      APP_ENV: "preview",
      STORAGE_WRITE_PREFIX: "previews/pr-1",
    });

    expect(result.APP_ENV).toBe("preview");
  });

  it("accepts production", () => {
    const result = envSchema.parse({
      ...productionEnv,
      OPERATIONS_EMAIL: "operations@example.com",
      APP_ENV: "production",
      META_WHATSAPP_ACCESS_TOKEN: "meta-token",
      META_WHATSAPP_PHONE_NUMBER_ID: "109876543210",
    });

    expect(result.APP_ENV).toBe("production");
  });
});

describe("envSchema deployment metadata", () => {
  it("uses local defaults", () => {
    const result = envSchema.parse({
      ...productionEnv,
      OPERATIONS_EMAIL: "operations@example.com",
    });

    expect(result.DEPLOYMENT_VERSION).toBe("local");
    expect(result.DEPLOYMENT_COMMIT).toBe("local");
  });

  it("accepts a deployment version and full git SHA", () => {
    const result = envSchema.parse({
      ...productionEnv,
      OPERATIONS_EMAIL: "operations@example.com",
      DEPLOYMENT_VERSION: "v1.0.0",
      DEPLOYMENT_COMMIT: "a".repeat(40),
    });

    expect(result.DEPLOYMENT_VERSION).toBe("v1.0.0");
    expect(result.DEPLOYMENT_COMMIT).toBe("a".repeat(40));
  });

  it("rejects an abbreviated deployment commit", () => {
    const result = envSchema.safeParse({
      ...productionEnv,
      OPERATIONS_EMAIL: "operations@example.com",
      DEPLOYMENT_COMMIT: "abc1234",
    });

    expect(result.success).toBe(false);
  });
});

describe("envSchema OTLP exporters", () => {
  const baseEnv = {
    ...productionEnv,
    OPERATIONS_EMAIL: "operations@example.com",
  };

  it("accepts optional Grafana Cloud OTLP settings", () => {
    const result = envSchema.safeParse({
      ...baseEnv,
      OTEL_EXPORTER_OTLP_ENDPOINT: "https://otlp-gateway-prod-us-east-0.grafana.net/otlp",
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://tempo.example.com/v1/traces",
      OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "https://mimir.example.com/v1/metrics",
      OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "http://127.0.0.1:4318/v1/logs",
      OTEL_EXPORTER_OTLP_HEADERS: "Authorization=Basic%20dGVzdA==",
      OTEL_SERVICE_NAME: "hyre-worker-nestjs",
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.OTEL_EXPORTER_OTLP_ENDPOINT).toBe(
        "https://otlp-gateway-prod-us-east-0.grafana.net/otlp",
      );
      expect(result.data.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT).toBe(
        "https://tempo.example.com/v1/traces",
      );
      expect(result.data.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT).toBe(
        "https://mimir.example.com/v1/metrics",
      );
      expect(result.data.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT).toBe("http://127.0.0.1:4318/v1/logs");
      expect(result.data.OTEL_EXPORTER_OTLP_HEADERS).toBe("Authorization=Basic%20dGVzdA==");
      expect(result.data.OTEL_SERVICE_NAME).toBe("hyre-worker-nestjs");
    }
  });

  it("treats blank optional OTLP values as omitted", () => {
    const result = envSchema.safeParse({
      ...baseEnv,
      OTEL_EXPORTER_OTLP_ENDPOINT: "",
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "",
      OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "",
      OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "",
      OTEL_EXPORTER_OTLP_HEADERS: "",
      OTEL_SERVICE_NAME: "",
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.OTEL_EXPORTER_OTLP_ENDPOINT).toBeUndefined();
      expect(result.data.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT).toBeUndefined();
      expect(result.data.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT).toBeUndefined();
      expect(result.data.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT).toBeUndefined();
      expect(result.data.OTEL_EXPORTER_OTLP_HEADERS).toBeUndefined();
      expect(result.data.OTEL_SERVICE_NAME).toBeUndefined();
    }
  });

  it("rejects a non-URL OTLP endpoint", () => {
    const result = envSchema.safeParse({
      ...baseEnv,
      OTEL_EXPORTER_OTLP_ENDPOINT: "not-a-url",
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["OTEL_EXPORTER_OTLP_ENDPOINT"],
          }),
        ]),
      );
    }
  });

  it("rejects a non-http OTLP endpoint protocol", () => {
    const result = envSchema.safeParse({
      ...baseEnv,
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "ftp://traces.example.com/v1/traces",
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"],
            message: "OTLP endpoint must use http:// or https://",
          }),
        ]),
      );
    }
  });
});

describe("envSchema SENTRY_DSN", () => {
  const baseEnv = {
    ...productionEnv,
    OPERATIONS_EMAIL: "operations@example.com",
  };

  it("accepts a valid optional Sentry DSN", () => {
    const omitted = envSchema.safeParse(baseEnv);
    expect(omitted.success).toBe(true);
    if (omitted.success) {
      expect(omitted.data.SENTRY_DSN).toBeUndefined();
    }

    const result = envSchema.safeParse({
      ...baseEnv,
      SENTRY_DSN: "https://abc123@o123.ingest.sentry.io/456",
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.SENTRY_DSN).toBe("https://abc123@o123.ingest.sentry.io/456");
    }
  });

  it("treats a blank SENTRY_DSN as omitted", () => {
    const result = envSchema.safeParse({
      ...baseEnv,
      SENTRY_DSN: "",
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.SENTRY_DSN).toBeUndefined();
    }
  });

  it("rejects a malformed SENTRY_DSN", () => {
    const result = envSchema.safeParse({
      ...baseEnv,
      SENTRY_DSN: "not-a-url",
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["SENTRY_DSN"],
            message: "SENTRY_DSN must use http:// or https://",
          }),
        ]),
      );
    }
  });

  it("rejects a non-http SENTRY_DSN protocol", () => {
    const result = envSchema.safeParse({
      ...baseEnv,
      SENTRY_DSN: "ftp://abc123@o123.ingest.sentry.io/456",
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["SENTRY_DSN"],
            message: "SENTRY_DSN must use http:// or https://",
          }),
        ]),
      );
    }
  });
});

describe("envSchema GRAFANA_TRACES_BASE_URL", () => {
  const baseEnv = {
    ...productionEnv,
    OPERATIONS_EMAIL: "operations@example.com",
  };
  const grafanaOrigin = "https://gallantcricket1373.grafana.net";

  it("accepts a valid optional Grafana traces URL", () => {
    const omitted = envSchema.safeParse(baseEnv);
    expect(omitted.success).toBe(true);
    if (omitted.success) {
      expect(omitted.data.GRAFANA_TRACES_BASE_URL).toBeUndefined();
    }

    const result = envSchema.safeParse({
      ...baseEnv,
      GRAFANA_TRACES_BASE_URL: grafanaOrigin,
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.GRAFANA_TRACES_BASE_URL).toBe(grafanaOrigin);
    }
  });

  it("treats a blank GRAFANA_TRACES_BASE_URL as omitted", () => {
    const result = envSchema.safeParse({
      ...baseEnv,
      GRAFANA_TRACES_BASE_URL: "",
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.GRAFANA_TRACES_BASE_URL).toBeUndefined();
    }
  });

  it.each([
    "not-a-url",
    "http://gallantcricket1373.grafana.net",
    "ftp://gallantcricket1373.grafana.net",
  ])("rejects %s", (value) => {
    const result = envSchema.safeParse({
      ...baseEnv,
      GRAFANA_TRACES_BASE_URL: value,
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["GRAFANA_TRACES_BASE_URL"],
            message: "GRAFANA_TRACES_BASE_URL must use https://",
          }),
        ]),
      );
    }
  });
});

describe("envSchema verification intervention encryption key", () => {
  it("requires a base64-encoded 32-byte key", () => {
    const valid = envSchema.safeParse({
      ...productionEnv,
      OPERATIONS_EMAIL: "ops@example.com",
    });
    expect(valid.success).toBe(true);

    const missing = envSchema.safeParse({
      ...productionEnv,
      OPERATIONS_EMAIL: "ops@example.com",
      VERIFICATION_INTERVENTION_ENCRYPTION_KEY: undefined,
    });
    expect(missing.success).toBe(false);

    const rejected = envSchema.safeParse({
      ...productionEnv,
      OPERATIONS_EMAIL: "ops@example.com",
      VERIFICATION_INTERVENTION_ENCRYPTION_KEY: Buffer.alloc(16, 7).toString("base64"),
    });
    expect(rejected.success).toBe(false);
    if (!rejected.success) {
      expect(rejected.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["VERIFICATION_INTERVENTION_ENCRYPTION_KEY"],
          }),
        ]),
      );
    }
  });
});

describe("envSchema API_KEY", () => {
  it("requires at least 8 characters when API_KEY is provided", () => {
    const tooShort = envSchema.safeParse({
      ...productionEnv,
      OPERATIONS_EMAIL: "ops@example.com",
      API_KEY: "short-7",
    });
    expect(tooShort.success).toBe(false);

    const valid = envSchema.safeParse({
      ...productionEnv,
      OPERATIONS_EMAIL: "ops@example.com",
      API_KEY: "a".repeat(8),
    });
    expect(valid.success).toBe(true);
  });
});

describe("envSchema DOCUMENT_PROXY_ALLOWED_ORIGINS", () => {
  it("defaults to an empty array and normalizes configured legacy document origins", () => {
    const defaults = envSchema.parse({
      ...productionEnv,
      OPERATIONS_EMAIL: "ops@example.com",
    });
    expect(defaults.DOCUMENT_PROXY_ALLOWED_ORIGINS).toEqual([]);

    const parsed = envSchema.parse({
      ...productionEnv,
      OPERATIONS_EMAIL: "ops@example.com",
      DOCUMENT_PROXY_ALLOWED_ORIGINS:
        "https://legacy-bucket.s3.eu-west-2.amazonaws.com/path, https://legacy-bucket.s3.eu-west-2.amazonaws.com",
    });
    expect(parsed.DOCUMENT_PROXY_ALLOWED_ORIGINS).toEqual([
      "https://legacy-bucket.s3.eu-west-2.amazonaws.com",
    ]);
  });
});

describe("envSchema SLOW_QUERY_THRESHOLD_MS", () => {
  it("treats blank or omitted SLOW_QUERY_THRESHOLD_MS as undefined", () => {
    const omitted = envSchema.parse({
      ...productionEnv,
      OPERATIONS_EMAIL: "ops@example.com",
    });
    expect(omitted.SLOW_QUERY_THRESHOLD_MS).toBeUndefined();

    const blank = envSchema.parse({
      ...productionEnv,
      OPERATIONS_EMAIL: "ops@example.com",
      SLOW_QUERY_THRESHOLD_MS: "",
    });
    expect(blank.SLOW_QUERY_THRESHOLD_MS).toBeUndefined();
  });

  it("coerces valid positive thresholds and rejects invalid values", () => {
    const valid = envSchema.parse({
      ...productionEnv,
      OPERATIONS_EMAIL: "ops@example.com",
      SLOW_QUERY_THRESHOLD_MS: "250",
    });
    expect(valid.SLOW_QUERY_THRESHOLD_MS).toBe(250);

    for (const bad of ["0", "-50", "abc", "70000"]) {
      const result = envSchema.safeParse({
        ...productionEnv,
        OPERATIONS_EMAIL: "ops@example.com",
        SLOW_QUERY_THRESHOLD_MS: bad,
      });
      expect(result.success).toBe(false);
    }
  });
});

describe("envSchema APP_REVIEW_EMAIL and APP_REVIEW_OTP", () => {
  it("allows omitting or blanking both reviewer auth env vars", () => {
    const omitted = envSchema.parse({
      ...productionEnv,
      OPERATIONS_EMAIL: "ops@example.com",
    });
    expect(omitted.APP_REVIEW_EMAIL).toBeUndefined();
    expect(omitted.APP_REVIEW_OTP).toBeUndefined();

    const blank = envSchema.parse({
      ...productionEnv,
      OPERATIONS_EMAIL: "ops@example.com",
      APP_REVIEW_EMAIL: "  ",
      APP_REVIEW_OTP: "",
    });
    expect(blank.APP_REVIEW_EMAIL).toBeUndefined();
    expect(blank.APP_REVIEW_OTP).toBeUndefined();
  });

  it("normalizes and accepts a valid reviewer email and 6-digit OTP pair", () => {
    const parsed = envSchema.parse({
      ...productionEnv,
      OPERATIONS_EMAIL: "ops@example.com",
      APP_REVIEW_EMAIL: "  Reviewer@Tripdly.com ",
      APP_REVIEW_OTP: "042917",
    });

    expect(parsed.APP_REVIEW_EMAIL).toBe("reviewer@tripdly.com");
    expect(parsed.APP_REVIEW_OTP).toBe("042917");
  });

  it("rejects setting only APP_REVIEW_EMAIL or only APP_REVIEW_OTP", () => {
    const onlyEmail = envSchema.safeParse({
      ...productionEnv,
      OPERATIONS_EMAIL: "ops@example.com",
      APP_REVIEW_EMAIL: "reviewer@tripdly.com",
    });
    expect(onlyEmail.success).toBe(false);
    if (!onlyEmail.success) {
      expect(onlyEmail.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["APP_REVIEW_OTP"],
            message:
              "APP_REVIEW_EMAIL and APP_REVIEW_OTP must be provided together or both omitted",
          }),
        ]),
      );
    }

    const onlyOtp = envSchema.safeParse({
      ...productionEnv,
      OPERATIONS_EMAIL: "ops@example.com",
      APP_REVIEW_OTP: "042917",
    });
    expect(onlyOtp.success).toBe(false);
    if (!onlyOtp.success) {
      expect(onlyOtp.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["APP_REVIEW_EMAIL"],
            message:
              "APP_REVIEW_EMAIL and APP_REVIEW_OTP must be provided together or both omitted",
          }),
        ]),
      );
    }
  });

  it.each(["12345", "1234567", "12ab56", "abcdef"])("rejects invalid APP_REVIEW_OTP %s", (otp) => {
    const result = envSchema.safeParse({
      ...productionEnv,
      OPERATIONS_EMAIL: "ops@example.com",
      APP_REVIEW_EMAIL: "reviewer@tripdly.com",
      APP_REVIEW_OTP: otp,
    });
    expect(result.success).toBe(false);
  });

  it("rejects an invalid APP_REVIEW_EMAIL", () => {
    const result = envSchema.safeParse({
      ...productionEnv,
      OPERATIONS_EMAIL: "ops@example.com",
      APP_REVIEW_EMAIL: "not-an-email",
      APP_REVIEW_OTP: "042917",
    });
    expect(result.success).toBe(false);
  });
});

describe("envSchema Meta WhatsApp settings", () => {
  it("defaults omitted or blank WHATSAPP_BOOKING_AGENT_ENABLED to false", () => {
    expect(
      envSchema.parse({
        ...productionEnv,
        OPERATIONS_EMAIL: "ops@example.com",
      }).WHATSAPP_BOOKING_AGENT_ENABLED,
    ).toBe(false);

    expect(
      envSchema.parse({
        ...productionEnv,
        OPERATIONS_EMAIL: "ops@example.com",
        WHATSAPP_BOOKING_AGENT_ENABLED: "",
      }).WHATSAPP_BOOKING_AGENT_ENABLED,
    ).toBe(false);

    expect(
      envSchema.parse({
        ...productionEnv,
        OPERATIONS_EMAIL: "ops@example.com",
        WHATSAPP_BOOKING_AGENT_ENABLED: "true",
        META_WHATSAPP_ACCESS_TOKEN: "meta-access-token",
        META_WHATSAPP_PHONE_NUMBER_ID: "109876543210",
        META_WHATSAPP_APP_SECRET: "meta-app-secret",
        META_WHATSAPP_VERIFY_TOKEN: "meta-verify-token",
      }).WHATSAPP_BOOKING_AGENT_ENABLED,
    ).toBe(true);
  });

  it("rejects whitespace-only META_WHATSAPP_ACCESS_TOKEN when phone number ID is set", () => {
    const result = envSchema.safeParse({
      ...productionEnv,
      OPERATIONS_EMAIL: "ops@example.com",
      META_WHATSAPP_ACCESS_TOKEN: "   ",
      META_WHATSAPP_PHONE_NUMBER_ID: "109876543210",
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["META_WHATSAPP_ACCESS_TOKEN"],
          }),
        ]),
      );
    }
  });

  it("trims whitespace and falls back to defaults for blank Meta settings", () => {
    const trimmed = envSchema.parse({
      ...productionEnv,
      OPERATIONS_EMAIL: "ops@example.com",
      META_WHATSAPP_ACCESS_TOKEN: "  meta-token  ",
      META_WHATSAPP_PHONE_NUMBER_ID: "  109876543210  ",
      META_WHATSAPP_API_VERSION: "  v22.0  ",
      META_WHATSAPP_TEMPLATE_LANGUAGE: "  en_GB  ",
    });
    expect(trimmed.META_WHATSAPP_ACCESS_TOKEN).toBe("meta-token");
    expect(trimmed.META_WHATSAPP_PHONE_NUMBER_ID).toBe("109876543210");
    expect(trimmed.META_WHATSAPP_API_VERSION).toBe("v22.0");
    expect(trimmed.META_WHATSAPP_TEMPLATE_LANGUAGE).toBe("en_GB");

    const blankDefaults = envSchema.parse({
      ...productionEnv,
      OPERATIONS_EMAIL: "ops@example.com",
      META_WHATSAPP_PHONE_NUMBER_ID: "   ",
      META_WHATSAPP_API_VERSION: "   ",
      META_WHATSAPP_TEMPLATE_LANGUAGE: "   ",
    });
    expect(blankDefaults.META_WHATSAPP_PHONE_NUMBER_ID).toBeUndefined();
    expect(blankDefaults.META_WHATSAPP_API_VERSION).toBe("v22.0");
    expect(blankDefaults.META_WHATSAPP_TEMPLATE_LANGUAGE).toBe("en");
  });
});
