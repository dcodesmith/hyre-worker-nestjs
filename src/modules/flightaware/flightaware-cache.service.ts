import { Inject, Injectable, OnModuleDestroy } from "@nestjs/common";
import type Redis from "ioredis";
import { PinoLogger } from "nestjs-pino";
import { parseIsoDateOnlyToUtc } from "./flightaware.const";
import type { ValidatedFlight } from "./flightaware.interface";

export const FLIGHTAWARE_REDIS_CLIENT = Symbol("FLIGHTAWARE_REDIS_CLIENT");
export type FlightAwareRedisClient = Redis;

const CACHE_KEY_PREFIX = "flightaware:search:v1";
const AIRPORT_CACHE_KEY_PREFIX = "flightaware:airport:v1";
const ALERT_PERMANENT_FAILURE_KEY_PREFIX = "flightaware:alert-perm-fail:v1";
const LIVE_FLIGHT_TTL_SECONDS = 60;
const SCHEDULED_FLIGHT_TTL_SECONDS = 24 * 60 * 60;
const LIVE_WINDOW_LEAD_MS = 48 * 60 * 60 * 1000;
const NOT_FOUND_TTL_SECONDS = 5 * 60;
const AIRPORT_TTL_SECONDS = 30 * 24 * 60 * 60;
const ALERT_PERMANENT_FAILURE_TTL_SECONDS = 5 * 24 * 60 * 60;

export function buildFlightAlertParamsFingerprint(params: {
  flightNumber: string;
  departureTime: Date;
  originCode?: string | null;
  originTimezone?: string | null;
  destinationCode?: string | null;
  destinationIATA?: string | null;
}): string {
  const destination = (params.destinationIATA || params.destinationCode || "").trim().toUpperCase();
  return [
    params.flightNumber.trim().toUpperCase(),
    params.departureTime.toISOString(),
    (params.originCode ?? "").trim().toUpperCase(),
    (params.originTimezone ?? "").trim(),
    destination,
  ].join("|");
}

export type CachedAirportInfo = {
  name?: string;
  city?: string;
  timezone?: string;
};

type FlightCacheEntry = {
  data: ValidatedFlight | null;
};

@Injectable()
export class FlightAwareCacheService implements OnModuleDestroy {
  constructor(
    @Inject(FLIGHTAWARE_REDIS_CLIENT) private readonly redis: FlightAwareRedisClient,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(FlightAwareCacheService.name);
  }

  async get(flightNumber: string, pickupDate: string): Promise<ValidatedFlight | null | undefined> {
    const key = this.getCacheKey(flightNumber, pickupDate);

    try {
      const raw = await this.redis.get(key);
      if (raw === null) {
        return undefined;
      }

      const entry = JSON.parse(raw) as FlightCacheEntry;
      if (!entry || typeof entry !== "object" || !("data" in entry)) {
        throw new Error("Invalid flight cache entry");
      }

      return entry.data;
    } catch (error) {
      this.logger.warn(
        { key, error: error instanceof Error ? error.message : String(error) },
        "Failed to read FlightAware cache; falling back to API",
      );
      return undefined;
    }
  }

  async set(flightNumber: string, pickupDate: string, data: ValidatedFlight | null): Promise<void> {
    const key = this.getCacheKey(flightNumber, pickupDate);
    const pickupDayUtc = parseIsoDateOnlyToUtc(pickupDate);
    let ttlSeconds = SCHEDULED_FLIGHT_TTL_SECONDS;
    if (data === null) {
      ttlSeconds = NOT_FOUND_TTL_SECONDS;
      if (pickupDayUtc) {
        const liveCutoffMs = pickupDayUtc.getTime() + 23 * 60 * 60 * 1000 - LIVE_WINDOW_LEAD_MS;
        const secondsUntilLiveWindow = Math.floor((liveCutoffMs - Date.now()) / 1000);
        if (secondsUntilLiveWindow > 0) {
          ttlSeconds = Math.min(NOT_FOUND_TTL_SECONDS, secondsUntilLiveWindow);
        }
      }
    } else if (data.isLive) {
      ttlSeconds = LIVE_FLIGHT_TTL_SECONDS;
    } else {
      const liveCutoffMs = pickupDayUtc
        ? pickupDayUtc.getTime() + 23 * 60 * 60 * 1000 - LIVE_WINDOW_LEAD_MS
        : Date.parse(data.scheduledDeparture || data.scheduledArrival) - LIVE_WINDOW_LEAD_MS;
      if (!Number.isNaN(liveCutoffMs)) {
        const secondsUntilLiveWindow = Math.floor((liveCutoffMs - Date.now()) / 1000);
        if (secondsUntilLiveWindow <= 0) {
          return;
        }
        ttlSeconds = Math.min(SCHEDULED_FLIGHT_TTL_SECONDS, secondsUntilLiveWindow);
      }
    }

    try {
      await this.redis.setex(key, ttlSeconds, JSON.stringify({ data } satisfies FlightCacheEntry));
    } catch (error) {
      this.logger.warn(
        { key, error: error instanceof Error ? error.message : String(error) },
        "Failed to write FlightAware cache",
      );
    }
  }

  async getAirport(code: string): Promise<CachedAirportInfo | undefined> {
    const key = this.getAirportCacheKey(code);

    try {
      const raw = await this.redis.get(key);
      if (raw === null) {
        return undefined;
      }

      const parsed = JSON.parse(raw) as CachedAirportInfo;
      if (!parsed || typeof parsed !== "object") {
        throw new Error("Invalid airport cache entry");
      }

      return parsed;
    } catch (error) {
      this.logger.warn(
        { key, error: error instanceof Error ? error.message : String(error) },
        "Failed to read FlightAware airport cache; falling back to API",
      );
      return undefined;
    }
  }

  async setAirport(code: string, data: CachedAirportInfo): Promise<void> {
    const key = this.getAirportCacheKey(code);

    try {
      await this.redis.setex(key, AIRPORT_TTL_SECONDS, JSON.stringify(data));
    } catch (error) {
      this.logger.warn(
        { key, error: error instanceof Error ? error.message : String(error) },
        "Failed to write FlightAware airport cache",
      );
    }
  }

  async hasPermanentAlertFailure(flightId: string, fingerprint: string): Promise<boolean> {
    const key = this.getAlertPermanentFailureKey(flightId);

    try {
      return (await this.redis.get(key)) === fingerprint;
    } catch (error) {
      this.logger.warn(
        { key, error: error instanceof Error ? error.message : String(error) },
        "Failed to read FlightAware permanent alert failure state",
      );
      return false;
    }
  }

  async markPermanentAlertFailure(flightId: string, fingerprint: string): Promise<void> {
    const key = this.getAlertPermanentFailureKey(flightId);

    try {
      await this.redis.setex(key, ALERT_PERMANENT_FAILURE_TTL_SECONDS, fingerprint);
    } catch (error) {
      this.logger.warn(
        { key, error: error instanceof Error ? error.message : String(error) },
        "Failed to write FlightAware permanent alert failure state",
      );
    }
  }

  async onModuleDestroy(): Promise<void> {
    try {
      await this.redis.quit();
    } catch (error) {
      this.logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        "Failed to quit FLIGHTAWARE_REDIS_CLIENT, forcing disconnect",
      );
      this.redis.disconnect();
    }
  }

  private getCacheKey(flightNumber: string, pickupDate: string): string {
    return `${CACHE_KEY_PREFIX}:${flightNumber.toUpperCase()}:${pickupDate}`;
  }

  private getAirportCacheKey(code: string): string {
    return `${AIRPORT_CACHE_KEY_PREFIX}:${code.trim().toUpperCase()}`;
  }

  private getAlertPermanentFailureKey(flightId: string): string {
    return `${ALERT_PERMANENT_FAILURE_KEY_PREFIX}:${flightId}`;
  }
}
