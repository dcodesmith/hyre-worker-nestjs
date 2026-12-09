import { InjectQueue } from "@nestjs/bullmq";
import { HttpStatus, Injectable, Optional } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { BookingStatus, BookingType, PaymentStatus } from "@prisma/client";
import { AxiosInstance } from "axios";
import type { Queue } from "bullmq";
import { formatInTimeZone } from "date-fns-tz";
import { PinoLogger } from "nestjs-pino";
import type { EnvConfig } from "src/config/env.config";
import { createHmacSignature } from "../../common/security/webhook-signature.helper";
import { DISABLE_FLIGHT_ALERT_JOB, FLIGHT_ALERTS_QUEUE } from "../../config/constants";
import { DatabaseService } from "../database/database.service";
import { HttpClientService } from "../http-client/http-client.service";
import { FlightAwareApiException, FlightRecordNotFoundException } from "./flightaware.error";
import type { CreateAlertParams } from "./flightaware.interface";
import type { DisableFlightAlertJobData, FlightAlertJobData } from "./flightaware-alert.interface";
import {
  buildFlightAlertParamsFingerprint,
  FlightAwareCacheService,
} from "./flightaware-cache.service";

const ALERT_PROVISIONING_STALE_MS = 2 * 60 * 1000;
const ACTIVE_PAID_AIRPORT_BOOKING_WHERE = {
  deletedAt: null,
  type: BookingType.AIRPORT_PICKUP,
  paymentStatus: PaymentStatus.PAID,
  status: { in: [BookingStatus.CONFIRMED, BookingStatus.ACTIVE] },
};

type FlightAlertClaim =
  | { kind: "existing"; alertId: string }
  | { kind: "skipped" }
  | { kind: "claimed"; claimedAt: Date };

@Injectable()
export class FlightAwareAlertService {
  private readonly apiKey: string;
  private readonly baseUrl = "https://aeroapi.flightaware.com/aeroapi";
  private readonly callbackUrl: string;
  private readonly webhookSecret: string;
  private readonly httpClient: AxiosInstance;

  constructor(
    private readonly configService: ConfigService<EnvConfig>,
    private readonly databaseService: DatabaseService,
    private readonly httpClientService: HttpClientService,
    private readonly logger: PinoLogger,
    @Optional() private readonly cacheService?: FlightAwareCacheService,
    @Optional()
    @InjectQueue(FLIGHT_ALERTS_QUEUE)
    private readonly flightAlertsQueue?: Queue<FlightAlertJobData | DisableFlightAlertJobData>,
  ) {
    this.logger.setContext(FlightAwareAlertService.name);
    this.apiKey = this.configService.get("FLIGHTAWARE_API_KEY", { infer: true });
    const callbackUrl = new URL(
      "/api/webhooks/flightaware",
      this.configService.get("AUTH_BASE_URL", { infer: true }),
    );
    this.callbackUrl = callbackUrl.toString();
    this.webhookSecret = this.configService.get("FLIGHTAWARE_WEBHOOK_SECRET", { infer: true });

    this.httpClient = this.httpClientService.createClient({
      baseURL: this.baseUrl,
      timeout: 30000,
      headers: {
        "x-apikey": this.apiKey,
        Accept: "application/json",
      },
      serviceName: "FlightAware",
    });
  }

  async createFlightAlert({
    flightNumber,
    departureTime,
    originCode,
    originTimezone,
    destinationCode,
    destinationIATA,
    flightId,
  }: CreateAlertParams & { flightId: string }): Promise<string> {
    const resolvedOriginTimezone = await this.resolveOriginTimezone(originCode, originTimezone);
    const dateStr = formatInTimeZone(departureTime, resolvedOriginTimezone, "yyyy-MM-dd");

    this.logger.info({ flightNumber, departureDate: dateStr }, "Creating FlightAware alert");

    const requestBody: Record<string, unknown> = {
      ident: flightNumber.toUpperCase(),
      start: dateStr,
      end: dateStr,
      eta: 60,
      events: {
        arrival: true,
        cancelled: true,
        departure: true,
        diverted: true,
        filed: false,
        out: false,
        off: false,
        on: false,
        in: false,
      },
      target_url: this.buildCallbackUrl(flightId),
    };

    const destination = destinationIATA || destinationCode;
    if (destination) {
      requestBody.destination = destination;
    }

    try {
      const response = await this.httpClient.post<void>("/alerts", requestBody);
      const alertId = response.headers.location?.match(/\/alerts\/([^/?#]+)/)?.[1];

      if (!alertId) {
        throw new FlightAwareApiException(
          "FlightAware alert response did not include an alert Location",
        );
      }

      this.logger.info({ alertId, flightNumber }, "FlightAware alert created");

      return alertId;
    } catch (error) {
      if (error instanceof FlightAwareApiException) {
        throw error;
      }

      const errorInfo = this.httpClientService.handleError(
        error,
        "createFlightAlert",
        "FlightAware",
      );

      if (errorInfo.status === HttpStatus.UNAUTHORIZED) {
        throw new FlightAwareApiException("FlightAware API authentication failed");
      }

      if (errorInfo.status === HttpStatus.TOO_MANY_REQUESTS) {
        throw new FlightAwareApiException("FlightAware API rate limit exceeded");
      }

      const isPermanent =
        errorInfo.status === HttpStatus.BAD_REQUEST ||
        errorInfo.status === HttpStatus.UNPROCESSABLE_ENTITY;

      throw new FlightAwareApiException(
        `FlightAware API error: ${errorInfo.status || errorInfo.message}`,
        { isPermanent },
      );
    }
  }

  private buildCallbackUrl(flightId: string): string {
    const callbackUrl = new URL(this.callbackUrl);
    callbackUrl.searchParams.set("flightId", flightId);
    callbackUrl.searchParams.set("signature", createHmacSignature(flightId, this.webhookSecret));
    return callbackUrl.toString();
  }

  private async resolveOriginTimezone(
    originCode?: string,
    originTimezone?: string,
  ): Promise<string> {
    if (originTimezone) {
      return originTimezone;
    }
    if (!originCode) {
      throw new FlightAwareApiException(
        "Origin airport code is required when origin timezone is unavailable",
      );
    }

    const cached = await this.cacheService?.getAirport(originCode);
    if (cached?.timezone) {
      return cached.timezone;
    }

    try {
      const response = await this.httpClient.get<{
        name?: string;
        city?: string;
        timezone?: string;
      }>(`/airports/${encodeURIComponent(originCode)}`);
      if (!response.data.timezone) {
        throw new FlightAwareApiException(
          `FlightAware did not return a timezone for origin airport ${originCode}`,
        );
      }
      await this.cacheService?.setAirport(originCode, {
        name: response.data.name,
        city: response.data.city,
        timezone: response.data.timezone,
      });
      return response.data.timezone;
    } catch (error) {
      if (error instanceof FlightAwareApiException) {
        throw error;
      }
      throw new FlightAwareApiException(
        `Unable to resolve timezone for origin airport ${originCode}`,
      );
    }
  }

  async getOrCreateFlightAlert(
    flightId: string,
    params: CreateAlertParams,
  ): Promise<string | null> {
    this.logger.info(
      { flightId, flightNumber: params.flightNumber },
      "Getting or creating flight alert",
    );

    const paramsFingerprint = buildFlightAlertParamsFingerprint(params);
    if (await this.cacheService?.hasPermanentAlertFailure(flightId, paramsFingerprint)) {
      this.logger.info(
        { flightId, flightNumber: params.flightNumber },
        "Skipping FlightAware alert provisioning; permanent failure already recorded for these parameters",
      );
      return null;
    }

    const lockId = this.getAdvisoryLockId(flightId);

    const claim = await this.databaseService.$transaction<FlightAlertClaim>(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${lockId})`;
      const flight = await tx.flight.findUnique({
        where: { id: flightId },
        select: {
          alertId: true,
          alertEnabled: true,
          alertProvisioningAt: true,
        },
      });

      if (!flight) {
        throw new FlightRecordNotFoundException(flightId);
      }

      if (flight.alertId && flight.alertEnabled) {
        return { kind: "existing", alertId: flight.alertId };
      }

      if (tx.booking?.count) {
        const activeCount = await tx.booking.count({
          where: { flightId, ...ACTIVE_PAID_AIRPORT_BOOKING_WHERE },
        });
        if (activeCount === 0) {
          return { kind: "skipped" };
        }
      }

      const claimedAt = new Date();
      const staleBefore = claimedAt.getTime() - ALERT_PROVISIONING_STALE_MS;
      if (flight.alertProvisioningAt && flight.alertProvisioningAt.getTime() > staleBefore) {
        throw new Error(`Flight alert provisioning is already in progress for ${flightId}`);
      }

      await tx.flight.update({
        where: { id: flightId },
        data: {
          alertProvisioningAt: claimedAt,
          alertLastAttemptAt: claimedAt,
        },
      });

      return { kind: "claimed", claimedAt };
    });

    if (claim.kind === "existing") {
      this.logger.info(
        { flightId, alertId: claim.alertId },
        "Flight already has active alert, reusing",
      );
      return claim.alertId;
    }

    if (claim.kind === "skipped") {
      this.logger.info(
        { flightId, flightNumber: params.flightNumber },
        "Skipping FlightAware alert provisioning; no active paid bookings remain",
      );
      return null;
    }

    let createdAlertId: string | null = null;
    try {
      createdAlertId = await this.createFlightAlert({ ...params, flightId });
      const persisted = await this.databaseService.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${lockId})`;
        if (tx.booking?.count) {
          const activeCount = await tx.booking.count({
            where: { flightId, ...ACTIVE_PAID_AIRPORT_BOOKING_WHERE },
          });
          if (activeCount === 0) {
            return { count: 0, noActiveBookings: true as const };
          }
        }
        const updated = await tx.flight.updateMany({
          where: {
            id: flightId,
            alertEnabled: false,
            alertProvisioningAt: claim.claimedAt,
          },
          data: {
            alertId: createdAlertId,
            alertEnabled: true,
            alertCreatedAt: new Date(),
            alertDisabledAt: null,
            alertProvisioningAt: null,
          },
        });
        return { count: updated.count, noActiveBookings: false as const };
      });
      if (persisted.noActiveBookings) {
        this.logger.info(
          { flightId, alertId: createdAlertId },
          "No active paid bookings remain after FlightAware alert creation; disabling alert",
        );
        await this.disableOrQueueFlightAlertDeletion(createdAlertId, flightId);
        await this.releaseFlightAlertClaim(flightId, claim.claimedAt);
        return null;
      }
      if (persisted.count !== 1) {
        throw new Error(`Flight alert provisioning claim was lost for ${flightId}`);
      }

      return createdAlertId;
    } catch (error) {
      if (createdAlertId) {
        await this.disableOrQueueFlightAlertDeletion(createdAlertId, flightId);
      }
      if (error instanceof FlightAwareApiException && error.isPermanent) {
        await this.cacheService?.markPermanentAlertFailure(flightId, paramsFingerprint);
      }

      await this.releaseFlightAlertClaim(flightId, claim.claimedAt);
      throw error;
    }
  }

  private async disableOrQueueFlightAlertDeletion(
    alertId: string,
    flightId: string,
  ): Promise<void> {
    try {
      await this.disableFlightAlert(alertId);
    } catch (cleanupError) {
      this.logger.error(
        {
          flightId,
          alertId,
          error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
        },
        "Inline FlightAware alert deletion failed; queueing retry",
      );
      if (this.flightAlertsQueue) {
        try {
          await this.flightAlertsQueue.add(
            DISABLE_FLIGHT_ALERT_JOB,
            { alertId, flightId },
            {
              jobId: `disable-flight-alert-${alertId}`,
              attempts: 5,
              backoff: { type: "exponential", delay: 10_000 },
              removeOnComplete: 100,
              removeOnFail: 50,
            },
          );
        } catch (queueError) {
          this.logger.error(
            {
              flightId,
              alertId,
              error: queueError instanceof Error ? queueError.message : String(queueError),
            },
            "Failed to enqueue FlightAware alert deletion retry",
          );
        }
      }
    }
  }

  private async releaseFlightAlertClaim(flightId: string, claimedAt: Date): Promise<void> {
    try {
      await this.databaseService.flight.updateMany({
        where: { id: flightId, alertProvisioningAt: claimedAt },
        data: { alertProvisioningAt: null },
      });
    } catch (error) {
      this.logger.error(
        {
          flightId,
          error: error instanceof Error ? error.message : String(error),
        },
        "Failed to release FlightAware alert provisioning claim",
      );
    }
  }

  private getAdvisoryLockId(flightId: string): number {
    return Array.from(flightId).reduce(
      (acc, char) => (acc * 31 + (char.codePointAt(0) ?? 0)) % 2147483647,
      0,
    );
  }

  async disableFlightAlertIfUnused(flightId: string): Promise<void> {
    try {
      const lockId = this.getAdvisoryLockId(flightId);
      const alertIdToDisable = await this.databaseService.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${lockId})`;
        const flight = await tx.flight.findUnique({
          where: { id: flightId },
          select: {
            id: true,
            alertId: true,
            alertEnabled: true,
            _count: {
              select: {
                bookings: {
                  where: ACTIVE_PAID_AIRPORT_BOOKING_WHERE,
                },
              },
            },
          },
        });

        if (!flight?.alertEnabled || !flight.alertId || flight._count.bookings > 0) {
          return null;
        }

        const updated = await tx.flight.updateMany({
          where: { id: flight.id, alertId: flight.alertId, alertEnabled: true },
          data: { alertEnabled: false, alertDisabledAt: new Date() },
        });
        return updated.count === 1 ? flight.alertId : null;
      });

      if (!alertIdToDisable) {
        return;
      }

      await this.disableOrQueueFlightAlertDeletion(alertIdToDisable, flightId);
    } catch (error) {
      this.logger.warn(
        { flightId, error: error instanceof Error ? error.message : String(error) },
        "Failed to disable unused FlightAware alert after booking cancellation",
      );
    }
  }

  async disableFlightAlert(alertId: string): Promise<void> {
    this.logger.info({ alertId }, "Disabling FlightAware alert");

    try {
      await this.httpClient.delete(`/alerts/${alertId}`);
      this.logger.info({ alertId }, "FlightAware alert deleted");
    } catch (error) {
      const errorInfo = this.httpClientService.handleError(
        error,
        "disableFlightAlert",
        "FlightAware",
      );

      if (errorInfo.status === HttpStatus.NOT_FOUND) {
        this.logger.info({ alertId }, "FlightAware alert already deleted");
        return;
      }

      if (errorInfo.status === HttpStatus.UNAUTHORIZED) {
        throw new FlightAwareApiException("FlightAware API authentication failed");
      }

      const isPermanent =
        errorInfo.status === HttpStatus.BAD_REQUEST ||
        errorInfo.status === HttpStatus.UNPROCESSABLE_ENTITY;

      throw new FlightAwareApiException(
        `FlightAware API error: ${errorInfo.status || errorInfo.message}`,
        { isPermanent },
      );
    }
  }
}
