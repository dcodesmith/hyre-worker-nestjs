import { ServiceUnavailableException } from "@nestjs/common";
import {
  type HealthCheckResult,
  HealthCheckService,
  PrismaHealthIndicator,
} from "@nestjs/terminus";
import { Test, type TestingModule } from "@nestjs/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DatabaseService } from "../database/database.service";
import { HealthService } from "./health.service";
import { RedisHealthIndicator } from "./redis-health.indicator";

describe("HealthService", () => {
  const okResult: HealthCheckResult = { status: "ok", details: {} };
  let check: ReturnType<typeof vi.fn>;
  let service: HealthService;

  beforeEach(async () => {
    vi.useFakeTimers();
    check = vi.fn().mockResolvedValue(okResult);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        HealthService,
        { provide: HealthCheckService, useValue: { check } },
        { provide: PrismaHealthIndicator, useValue: { pingCheck: vi.fn() } },
        { provide: DatabaseService, useValue: {} },
        { provide: RedisHealthIndicator, useValue: { check: vi.fn() } },
      ],
    }).compile();

    service = module.get<HealthService>(HealthService);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("coalesces concurrent checks into one", async () => {
    await expect(Promise.all([service.checkHealth(), service.checkHealth()])).resolves.toEqual([
      okResult,
      okResult,
    ]);

    expect(check).toHaveBeenCalledTimes(1);
  });

  it("reuses the last result for 3 seconds", async () => {
    await service.checkHealth();
    vi.advanceTimersByTime(2_999);
    await service.checkHealth();

    expect(check).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1);
    await service.checkHealth();

    expect(check).toHaveBeenCalledTimes(2);
  });

  it("caches failures for the same window", async () => {
    check.mockRejectedValueOnce(new ServiceUnavailableException());

    await expect(service.checkHealth()).rejects.toThrow(ServiceUnavailableException);
    await expect(service.checkHealth()).rejects.toThrow(ServiceUnavailableException);
    expect(check).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(3_000);

    await expect(service.checkHealth()).resolves.toBe(okResult);
    expect(check).toHaveBeenCalledTimes(2);
  });
});
