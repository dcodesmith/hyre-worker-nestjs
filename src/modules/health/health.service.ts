import { Injectable } from "@nestjs/common";
import { HealthCheckResult, HealthCheckService, PrismaHealthIndicator } from "@nestjs/terminus";
import { DatabaseService } from "../database/database.service";
import { RedisHealthIndicator } from "./redis-health.indicator";

const HEALTH_CHECK_CACHE_MS = 3_000;

@Injectable()
export class HealthService {
  private lastCheck?: Promise<HealthCheckResult>;
  private lastCheckExpiresAt = 0;

  constructor(
    private readonly healthCheckService: HealthCheckService,
    private readonly prismaHealth: PrismaHealthIndicator,
    private readonly databaseService: DatabaseService,
    private readonly redisHealth: RedisHealthIndicator,
  ) {}

  /**
   * Concurrent callers share one in-flight check, and its outcome (success or failure)
   * is reused for a short window so request floods cannot fan out to Postgres/Redis.
   */
  checkHealth(): Promise<HealthCheckResult> {
    if (this.lastCheck && Date.now() < this.lastCheckExpiresAt) {
      return this.lastCheck;
    }

    const check = this.healthCheckService.check([
      () => this.prismaHealth.pingCheck("database", this.databaseService),
      () => this.redisHealth.check("redis"),
    ]);
    const expire = () => {
      this.lastCheckExpiresAt = Date.now() + HEALTH_CHECK_CACHE_MS;
    };
    this.lastCheck = check;
    this.lastCheckExpiresAt = Number.POSITIVE_INFINITY;
    check.then(expire, expire);
    return check;
  }
}
