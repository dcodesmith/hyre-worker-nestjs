import {
  Controller,
  Get,
  Header,
  HttpStatus,
  Res,
  ServiceUnavailableException,
} from "@nestjs/common";
import type { Response } from "express";
import { HealthService } from "./health.service";

@Controller("health")
export class HealthController {
  constructor(private readonly healthService: HealthService) {}

  /**
   * Public liveness/readiness probe. Indicator details stay in logs, not the response.
   */
  @Get()
  @Header("Cache-Control", "no-store")
  async checkHealth(
    @Res({ passthrough: true }) response: Response,
  ): Promise<{ status: "ok" | "error" }> {
    try {
      await this.healthService.checkHealth();
      return { status: "ok" };
    } catch (error) {
      if (!(error instanceof ServiceUnavailableException)) throw error;
      response.status(HttpStatus.SERVICE_UNAVAILABLE);
      return { status: "error" };
    }
  }
}
