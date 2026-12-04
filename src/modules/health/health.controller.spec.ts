import { HttpStatus, ServiceUnavailableException } from "@nestjs/common";
import type { Response } from "express";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HealthController } from "./health.controller";
import type { HealthService } from "./health.service";

describe("HealthController", () => {
  let checkHealth: ReturnType<typeof vi.fn>;
  let response: Response;
  let controller: HealthController;

  beforeEach(() => {
    checkHealth = vi.fn();
    response = { status: vi.fn() } as unknown as Response;
    controller = new HealthController({ checkHealth } as unknown as HealthService);
  });

  it("returns only the ok status when healthy", async () => {
    checkHealth.mockResolvedValue({ status: "ok", info: { database: { status: "up" } } });

    await expect(controller.checkHealth(response)).resolves.toStrictEqual({ status: "ok" });
    expect(response.status).not.toHaveBeenCalled();
  });

  it("returns a 503 without indicator details when unhealthy", async () => {
    checkHealth.mockRejectedValue(
      new ServiceUnavailableException({ status: "error", error: { redis: { message: "down" } } }),
    );

    await expect(controller.checkHealth(response)).resolves.toStrictEqual({ status: "error" });
    expect(response.status).toHaveBeenCalledWith(HttpStatus.SERVICE_UNAVAILABLE);
  });

  it("rethrows unexpected errors", async () => {
    checkHealth.mockRejectedValue(new Error("boom"));

    await expect(controller.checkHealth(response)).rejects.toThrow("boom");
  });
});
