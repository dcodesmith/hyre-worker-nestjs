import { HttpStatus, type INestApplication, ServiceUnavailableException } from "@nestjs/common";
import { Test, type TestingModule } from "@nestjs/testing";
import request from "supertest";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { HealthController } from "./health.controller";
import { HealthService } from "./health.service";

describe("HealthController", () => {
  let checkHealth: ReturnType<typeof vi.fn>;
  let app: INestApplication;

  beforeEach(async () => {
    checkHealth = vi.fn();

    const module: TestingModule = await Test.createTestingModule({
      controllers: [HealthController],
      providers: [{ provide: HealthService, useValue: { checkHealth } }],
    }).compile();

    app = module.createNestApplication({ logger: false });
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  it("returns only the ok status with no-store when healthy", async () => {
    checkHealth.mockResolvedValue({ status: "ok", info: { database: { status: "up" } } });

    await request(app.getHttpServer())
      .get("/health")
      .expect(HttpStatus.OK)
      .expect("Cache-Control", "no-store")
      .expect({ status: "ok" });
  });

  it("returns 503 without indicator details when unhealthy", async () => {
    checkHealth.mockRejectedValue(
      new ServiceUnavailableException({ status: "error", error: { redis: { message: "down" } } }),
    );

    await request(app.getHttpServer())
      .get("/health")
      .expect(HttpStatus.SERVICE_UNAVAILABLE)
      .expect("Cache-Control", "no-store")
      .expect({ status: "error" });
  });

  it("does not swallow unexpected errors", async () => {
    checkHealth.mockRejectedValue(new Error("boom"));

    await request(app.getHttpServer()).get("/health").expect(HttpStatus.INTERNAL_SERVER_ERROR);
  });
});
