import { createHmac } from "node:crypto";
import { type ExecutionContext, ForbiddenException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Test } from "@nestjs/testing";
import { describe, expect, it, vi } from "vitest";
import { mockPinoLoggerToken } from "@/testing/nest-pino-logger.mock";
import { MetaWebhookGuard } from "./meta-webhook.guard";

function createHttpContext(headers: Record<string, string | undefined>, rawBody?: Buffer) {
  return {
    switchToHttp: () => ({
      getRequest: () => ({
        headers,
        rawBody,
      }),
    }),
  } as unknown as ExecutionContext;
}

describe("MetaWebhookGuard", () => {
  async function createGuard(appSecret?: string): Promise<MetaWebhookGuard> {
    const module = await Test.createTestingModule({
      providers: [
        MetaWebhookGuard,
        {
          provide: ConfigService,
          useValue: {
            get: vi.fn((key: string) =>
              key === "META_WHATSAPP_APP_SECRET" ? appSecret : undefined,
            ),
          },
        },
      ],
    })
      .useMocker(mockPinoLoggerToken)
      .compile();

    return module.get(MetaWebhookGuard);
  }

  it("allows requests with a valid x-hub-signature-256 HMAC over rawBody", async () => {
    const appSecret = "meta-app-secret-123";
    const guard = await createGuard(appSecret);
    const rawBody = Buffer.from(JSON.stringify({ object: "whatsapp_business_account" }));
    const signature = `sha256=${createHmac("sha256", appSecret).update(rawBody).digest("hex")}`;

    expect(
      guard.canActivate(createHttpContext({ "x-hub-signature-256": signature }, rawBody)),
    ).toBe(true);
  });

  it("rejects missing secret, missing signature, missing rawBody, and invalid HMAC", async () => {
    const rawBody = Buffer.from('{"entry":[]}');
    const unconfiguredGuard = await createGuard(undefined);
    expect(() =>
      unconfiguredGuard.canActivate(
        createHttpContext({ "x-hub-signature-256": `sha256=${"a".repeat(64)}` }, rawBody),
      ),
    ).toThrow(ForbiddenException);

    const guard = await createGuard("meta-app-secret-123");
    expect(() => guard.canActivate(createHttpContext({}, rawBody))).toThrow(ForbiddenException);
    expect(() =>
      guard.canActivate(createHttpContext({ "x-hub-signature-256": "sha256=not-hex" }, rawBody)),
    ).toThrow(ForbiddenException);
    expect(() =>
      guard.canActivate(createHttpContext({ "x-hub-signature-256": `sha256=${"a".repeat(64)}` })),
    ).toThrow(ForbiddenException);
    expect(() =>
      guard.canActivate(
        createHttpContext({ "x-hub-signature-256": `sha256=${"a".repeat(64)}` }, rawBody),
      ),
    ).toThrow(ForbiddenException);
  });
});
