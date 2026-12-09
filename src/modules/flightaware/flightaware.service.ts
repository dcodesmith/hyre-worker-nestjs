import { HttpStatus, Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { AxiosInstance } from "axios";
import { formatDistanceToNow } from "date-fns";
import { PinoLogger } from "nestjs-pino";
import { EnvConfig } from "src/config/env.config";
import { HttpClientService } from "../http-client/http-client.service";
import {
  FLIGHT_NUMBER_REGEX,
  IATA_TO_ICAO_MAP,
  ISO_DATE_ONLY_REGEX,
  normalizeFlightNumber,
  parseFlightNumberParts,
  parseIsoDateOnlyToUtc,
  toFlightAwareDateTime,
} from "./flightaware.const";
import {
  FlightAlreadyLandedException,
  FlightAwareApiException,
  FlightNonLagosDestinationException,
  FlightNotFoundException,
  InvalidFlightNumberException,
} from "./flightaware.error";
import type {
  FlightAwareFlightLeg,
  FlightAwareResponse,
  FlightAwareScheduledFlight,
  FlightAwareSchedulesResponse,
  SearchFlightResult,
  ValidatedFlight,
} from "./flightaware.interface";
import { type CachedAirportInfo, FlightAwareCacheService } from "./flightaware-cache.service";

/**
 * Internal result type for flight validation (used for caching and internal processing).
 * The public API throws exceptions instead of returning this type.
 */
type InternalFlightResult =
  | { type: "success"; flight: ValidatedFlight }
  | { type: "alreadyLanded"; flightNumber: string; landedTime: string; nextFlightDate?: string }
  | { type: "notFound" }
  | { type: "error"; message: string };

const SUPPORTED_PICKUP_DESTINATIONS = new Set(["LOS"]);
const SUPPORTED_ALREADY_LANDED_DESTINATIONS = new Set(["LOS"]);

/**
 * Service for interacting with FlightAware AeroAPI
 * Handles flight validation and alert management
 */
@Injectable()
export class FlightAwareService {
  private readonly apiKey: string;
  private readonly timezone: string;
  private readonly baseUrl = "https://aeroapi.flightaware.com/aeroapi";
  private readonly httpClient: AxiosInstance;

  constructor(
    private readonly configService: ConfigService<EnvConfig>,
    private readonly httpClientService: HttpClientService,
    private readonly cacheService: FlightAwareCacheService,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(FlightAwareService.name);
    this.apiKey = this.configService.get("FLIGHTAWARE_API_KEY", { infer: true });
    this.timezone = this.configService.get("TZ", { infer: true });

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

  /**
   * Validate and search for a flight using FlightAware AeroAPI.
   *
   * @param flightNumber - IATA flight number (e.g., "BA74", "AA123")
   * @param pickupDate - ISO date string (e.g., "2025-12-25")
   * @returns The validated flight data
   * @throws FlightNotFoundException if the flight is not found
   * @throws FlightAlreadyLandedException if the flight has already landed
   * @throws InvalidFlightNumberException if the flight number format is invalid
   * @throws FlightAwareApiException if there's an API error
   */
  async validateFlight(
    flightNumber: string,
    pickupDate: string,
    options: { skipCache?: boolean } = {},
  ): Promise<ValidatedFlight> {
    // 1. Validate format
    const normalizedFlightNumber = normalizeFlightNumber(flightNumber);
    if (!this.isValidFlightNumberFormat(normalizedFlightNumber)) {
      throw new InvalidFlightNumberException(flightNumber);
    }

    const normalizedPickupDate = this.normalizePickupDate(pickupDate);

    // 2. Check cache
    if (!options.skipCache) {
      const cached = await this.cacheService.get(normalizedFlightNumber, normalizedPickupDate);
      if (cached !== undefined) {
        this.logger.debug(
          { flightNumber: normalizedFlightNumber, pickupDate: normalizedPickupDate },
          "Flight cache HIT",
        );
        if (cached === null) {
          throw new FlightNotFoundException(normalizedFlightNumber, normalizedPickupDate);
        }
        return cached;
      }
    }

    this.logger.debug(
      { flightNumber: normalizedFlightNumber, pickupDate: normalizedPickupDate },
      "Flight cache MISS - calling API",
    );

    // 3. Calculate search window
    const { startDate, endDate, pickupDateEndUtc } =
      this.getPickupSearchWindow(normalizedPickupDate);

    // Use live API only when the full Lagos pickup date fits within AeroAPI's 48h live horizon.
    const now = new Date();
    const maxEndDate = new Date(now.getTime() + 48 * 60 * 60 * 1000);
    const useLiveAPI = pickupDateEndUtc.getTime() <= maxEndDate.getTime();

    let result: InternalFlightResult;

    if (useLiveAPI) {
      const cappedEndDate = new Date(Math.min(endDate.getTime(), maxEndDate.getTime()));

      result = await this.fetchLiveFlight(
        normalizedFlightNumber,
        startDate,
        cappedEndDate,
        normalizedPickupDate,
      );
    } else {
      result = await this.fetchScheduledFlight(
        normalizedFlightNumber,
        startDate,
        endDate,
        normalizedPickupDate,
      );
    }

    // Convert result to exception or return flight
    return this.handleFlightResult(result, normalizedFlightNumber, normalizedPickupDate);
  }

  async searchAirportPickupFlight(
    flightNumber: string,
    pickupDate: string,
    options: { skipCache?: boolean } = {},
  ): Promise<SearchFlightResult> {
    const flight = await this.validateFlight(flightNumber, pickupDate, options);
    const destinationCode = this.normalizeDestinationCode(
      flight.destinationIATA,
      flight.destination,
    );

    if (!destinationCode || !SUPPORTED_PICKUP_DESTINATIONS.has(destinationCode)) {
      const destinationName = flight.destinationIATA || flight.destination;
      const originName = flight.originIATA || flight.origin;
      throw new FlightNonLagosDestinationException(flightNumber, originName, destinationName);
    }

    return {
      flight,
      warning: this.getArrivalWarning(flight),
    };
  }

  /**
   * Convert internal flight result to either a ValidatedFlight or throw an exception.
   */
  private async handleFlightResult(
    result: InternalFlightResult,
    flightNumber: string,
    pickupDate: string,
  ): Promise<ValidatedFlight> {
    switch (result.type) {
      case "success":
        await this.cacheService.set(flightNumber, pickupDate, result.flight);
        return result.flight;

      case "notFound":
        await this.cacheService.set(flightNumber, pickupDate, null);
        throw new FlightNotFoundException(flightNumber, pickupDate);

      case "alreadyLanded":
        // Don't cache - time sensitive
        throw new FlightAlreadyLandedException(
          result.flightNumber,
          result.landedTime,
          result.nextFlightDate,
        );

      case "error":
        // Don't cache errors
        throw new FlightAwareApiException(result.message);
    }
  }

  private getArrivalWarning(flight: { arrivalTime: string }): string | undefined {
    const arrivalTime = new Date(flight.arrivalTime);
    const now = new Date();
    const oneHourFromNow = new Date(now.getTime() + 60 * 60 * 1000);

    if (arrivalTime < now) {
      return "This flight has already landed.";
    }

    if (arrivalTime < oneHourFromNow) {
      const timeUntilArrival = formatDistanceToNow(arrivalTime, { addSuffix: false });
      return `This flight arrives in ${timeUntilArrival}. We require at least 1 hour advance notice to arrange an airport pickup. For immediate pickup needs, please contact us directly.`;
    }

    return undefined;
  }

  /**
   * Validate flight number format
   */
  isValidFlightNumberFormat(flightNumber: string): boolean {
    return FLIGHT_NUMBER_REGEX.test(flightNumber);
  }

  // Private methods

  private getPickupSearchWindow(pickupDate: string): {
    startDate: Date;
    endDate: Date;
    pickupDateEndUtc: Date;
  } {
    const isDateOnly = ISO_DATE_ONLY_REGEX.test(pickupDate);
    const dateOnlyUtc = parseIsoDateOnlyToUtc(pickupDate);
    if (isDateOnly && !dateOnlyUtc) {
      throw new FlightAwareApiException(`Invalid pickup date: ${pickupDate}`);
    }

    const baseUtcDate = dateOnlyUtc ?? this.buildUtcDateFromIsoString(pickupDate);

    const startDate = new Date(baseUtcDate);
    startDate.setUTCHours(startDate.getUTCHours() - 12, 0, 0, 0);

    const endDate = new Date(baseUtcDate);
    endDate.setUTCDate(endDate.getUTCDate() + 1);
    endDate.setUTCHours(endDate.getUTCHours() + 12, 0, 0, 0);

    // End of calendar day in Africa/Lagos (UTC+1) is 23:00Z on the same UTC date.
    const pickupDateEndUtc = new Date(baseUtcDate.getTime() + 23 * 60 * 60 * 1000);

    return { startDate, endDate, pickupDateEndUtc };
  }

  private normalizePickupDate(value: string): string {
    const dateOnlyUtc = parseIsoDateOnlyToUtc(value);
    if (dateOnlyUtc) {
      return value;
    }

    const calendarDate = value.slice(0, 10);
    if (
      ISO_DATE_ONLY_REGEX.test(value) ||
      (ISO_DATE_ONLY_REGEX.test(calendarDate) && !parseIsoDateOnlyToUtc(calendarDate))
    ) {
      throw new FlightAwareApiException(`Invalid pickup date: ${value}`);
    }

    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) {
      throw new FlightAwareApiException(`Invalid pickup date: ${value}`);
    }

    return this.toLocaleDateString(parsed);
  }

  private buildUtcDateFromIsoString(value: string): Date {
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) {
      throw new FlightAwareApiException(`Invalid pickup date: ${value}`);
    }
    return new Date(Date.UTC(parsed.getUTCFullYear(), parsed.getUTCMonth(), parsed.getUTCDate()));
  }

  private async fetchLiveFlight(
    flightNumber: string,
    startDate: Date,
    endDate: Date,
    pickupDate: string,
  ): Promise<InternalFlightResult> {
    const start = toFlightAwareDateTime(startDate);
    const end = toFlightAwareDateTime(endDate);

    const tryFlightNumber = async (flightNum: string): Promise<InternalFlightResult | null> => {
      const apiUrl = `/flights/${encodeURIComponent(flightNum)}?start=${start}&end=${end}`;
      this.logger.debug({ apiUrl }, "FlightAware LIVE API request");

      try {
        const response = await this.httpClient.get<FlightAwareResponse>(apiUrl);
        const data = response.data;

        const { matchingFlight, landedFlight, nextFlightDate } = this.findMatchingFlight(
          data.flights,
          pickupDate,
        );

        if (matchingFlight) {
          return this.buildSuccessResult(matchingFlight, flightNumber);
        }

        if (landedFlight) {
          const landedResult = this.buildAlreadyLandedResult(
            landedFlight,
            flightNumber,
            nextFlightDate,
          );
          if (landedResult) return landedResult;
        }

        return { type: "notFound" };
      } catch (error) {
        return this.handleApiError(error, flightNum, "fetchLiveFlight");
      }
    };

    let result = await tryFlightNumber(flightNumber);
    if (result && result.type !== "notFound") return result;

    // Try converting IATA to ICAO
    const icaoFlightNumber = this.convertIATAToICAO(flightNumber);
    if (icaoFlightNumber) {
      result = await tryFlightNumber(icaoFlightNumber);
      if (result && result.type !== "notFound") return result;
    }

    return { type: "notFound" };
  }

  private async fetchScheduledFlight(
    flightNumber: string,
    startDate: Date,
    endDate: Date,
    pickupDate: string,
  ): Promise<InternalFlightResult> {
    const startDateStr = startDate.toISOString().split("T")[0];
    const endDateStr = endDate.toISOString().split("T")[0];

    const tryScheduledFlight = async (flightNum: string): Promise<InternalFlightResult | null> => {
      const parts = parseFlightNumberParts(flightNum);
      if (!parts) {
        return { type: "notFound" };
      }

      const apiUrl = `/schedules/${startDateStr}/${endDateStr}?airline=${encodeURIComponent(parts.airlineCode)}&flight_number=${encodeURIComponent(parts.flightNumDigits)}`;
      this.logger.debug({ apiUrl }, "FlightAware SCHEDULES API request");

      try {
        const response = await this.httpClient.get<FlightAwareSchedulesResponse>(apiUrl);
        const data = response.data;

        if (!data.scheduled || data.scheduled.length === 0) {
          return { type: "notFound" };
        }

        const scheduledFlight = this.findScheduledFlight(data.scheduled, flightNum, pickupDate);
        if (!scheduledFlight) {
          return { type: "notFound" };
        }

        return await this.buildScheduledSuccessResult(scheduledFlight, flightNumber);
      } catch (error) {
        return this.handleApiError(error, flightNum, "fetchScheduledFlight");
      }
    };

    let result = await tryScheduledFlight(flightNumber);
    if (result && result.type !== "notFound") return result;

    const icaoFlightNumber = this.convertIATAToICAO(flightNumber);
    if (icaoFlightNumber) {
      result = await tryScheduledFlight(icaoFlightNumber);
      if (result && result.type !== "notFound") return result;
    }

    return { type: "notFound" };
  }

  private convertIATAToICAO(flightNumber: string): string | null {
    const parts = parseFlightNumberParts(flightNumber);
    if (!parts) return null;

    const icaoCode = IATA_TO_ICAO_MAP[parts.airlineCode];
    return icaoCode ? `${icaoCode}${parts.flightNumDigits}` : null;
  }

  private handleApiError(
    error: unknown,
    flightNum: string,
    operation = "fetchFlight",
  ): InternalFlightResult {
    const errorInfo = this.httpClientService.handleError(error, operation, "FlightAware");
    this.logger.warn(
      { operation, status: errorInfo.status, flightNum, detail: errorInfo.message },
      "FlightAware API error",
    );

    if (errorInfo.status === HttpStatus.NOT_FOUND) {
      return { type: "notFound" };
    }
    if (errorInfo.status === HttpStatus.UNAUTHORIZED) {
      return { type: "error", message: "FlightAware API authentication failed" };
    }
    if (errorInfo.status === HttpStatus.TOO_MANY_REQUESTS) {
      return { type: "error", message: "FlightAware API rate limit exceeded" };
    }

    return {
      type: "error",
      message: `FlightAware API error: ${errorInfo.status || errorInfo.message}`,
    };
  }

  private findMatchingFlight(
    flights: FlightAwareFlightLeg[],
    pickupDateStr: string,
  ): {
    matchingFlight: FlightAwareFlightLeg | null;
    landedFlight: FlightAwareFlightLeg | null;
    nextFlightDate: string | null;
  } {
    const now = new Date();
    const matchingFlights: FlightAwareFlightLeg[] = [];
    let landedFlight: FlightAwareFlightLeg | null = null;
    let nextFlightDate: string | null = null;

    for (const flight of flights) {
      if (flight.cancelled) {
        continue;
      }

      const arrival = this.getFlightArrivalFields(flight);
      const scheduledArrivalDate = new Date(arrival.scheduledArrival);
      const currentArrivalDate = new Date(arrival.arrivalTime);
      const scheduledLocaleDateStr = this.toLocaleDateString(scheduledArrivalDate);

      if (scheduledLocaleDateStr === pickupDateStr) {
        if (currentArrivalDate < now) {
          if (
            !landedFlight ||
            this.isLagosDestination(flight.destination.code_iata, flight.destination.code)
          ) {
            landedFlight = flight;
          }
        } else {
          matchingFlights.push(flight);
        }
      } else if (currentArrivalDate > now && !nextFlightDate) {
        nextFlightDate = scheduledLocaleDateStr;
      }
    }

    const upcomingLagosFlight = matchingFlights.find((flight) =>
      this.isLagosDestination(flight.destination.code_iata, flight.destination.code),
    );
    const hasLandedLagosFlight =
      landedFlight !== null &&
      this.isLagosDestination(landedFlight.destination.code_iata, landedFlight.destination.code);
    const matchingFlight =
      upcomingLagosFlight ?? (hasLandedLagosFlight ? null : (matchingFlights[0] ?? null));

    return { matchingFlight, landedFlight, nextFlightDate };
  }

  private findScheduledFlight(
    scheduled: FlightAwareScheduledFlight[],
    flightNum: string,
    pickupDateStr: string,
  ): FlightAwareScheduledFlight | null {
    const normalizedFlight = flightNum.toUpperCase();
    const matchingDate = scheduled.filter((flight) => {
      const scheduledArrival = flight.scheduled_in ?? flight.scheduled_on;
      if (!scheduledArrival) {
        return false;
      }
      const arrivalDate = new Date(scheduledArrival);
      return (
        !Number.isNaN(arrivalDate.getTime()) &&
        this.toLocaleDateString(arrivalDate) === pickupDateStr
      );
    });
    if (matchingDate.length === 0) {
      return null;
    }

    const lagosFlights = matchingDate.filter((flight) =>
      this.isLagosDestination(flight.destination_iata ?? undefined, flight.destination),
    );
    const pool = lagosFlights.length > 0 ? lagosFlights : matchingDate;

    return (
      pool.find(
        (flight) =>
          flight.ident_iata?.toUpperCase() === normalizedFlight ||
          flight.actual_ident_iata?.toUpperCase() === normalizedFlight ||
          flight.ident?.toUpperCase() === normalizedFlight ||
          flight.ident_icao?.toUpperCase() === normalizedFlight,
      ) ??
      pool[0] ??
      null
    );
  }

  private buildSuccessResult(
    flight: FlightAwareFlightLeg,
    flightNumber: string,
  ): InternalFlightResult {
    const arrival = this.getFlightArrivalFields(flight);

    return {
      type: "success",
      flight: {
        flightNumber,
        flightId: flight.fa_flight_id,
        origin: flight.origin.code,
        originIATA: flight.origin.code_iata,
        originTimezone: flight.origin.timezone,
        originName: flight.origin.name,
        destination: flight.destination.code,
        destinationIATA: flight.destination.code_iata,
        destinationName: flight.destination.name,
        destinationCity: flight.destination.city,
        scheduledDeparture: flight.scheduled_out ?? flight.scheduled_off,
        scheduledArrival: arrival.scheduledArrival,
        estimatedArrival: arrival.estimatedArrival,
        actualArrival: arrival.actualArrival,
        arrivalTime: arrival.arrivalTime,
        arrivalTimeSource: arrival.arrivalTimeSource,
        status: flight.status,
        aircraftType: flight.aircraft_type,
        delay: flight.delay,
        isLive: true,
      },
    };
  }

  private async buildScheduledSuccessResult(
    scheduledFlight: FlightAwareScheduledFlight,
    flightNumber: string,
  ): Promise<InternalFlightResult> {
    const scheduledArrival = scheduledFlight.scheduled_in ?? scheduledFlight.scheduled_on;
    const scheduledDeparture = scheduledFlight.scheduled_out ?? scheduledFlight.scheduled_off;

    if (!scheduledArrival || !scheduledDeparture) {
      return { type: "notFound" };
    }

    const estimatedArrival =
      scheduledFlight.estimated_in ?? scheduledFlight.estimated_on ?? undefined;
    const actualArrival = scheduledFlight.actual_in ?? scheduledFlight.actual_on ?? undefined;
    const arrival = this.resolveArrivalTime(scheduledArrival, estimatedArrival, actualArrival);

    // Fetch cached airport info only for supported Lagos destinations so non-Lagos lookups don't waste AeroAPI calls.
    let destinationName: string | undefined;
    let destinationCity: string | undefined;
    let originName: string | undefined;
    let originTimezone: string | undefined;

    if (
      this.isLagosDestination(
        scheduledFlight.destination_iata ?? undefined,
        scheduledFlight.destination,
      )
    ) {
      const [destinationInfo, originInfo] = await Promise.all([
        this.getCachedAirportInfo(scheduledFlight.destination),
        this.getCachedAirportInfo(scheduledFlight.origin),
      ]);

      destinationName = destinationInfo?.name;
      destinationCity = destinationInfo?.city;
      originName = originInfo?.name;
      originTimezone = originInfo?.timezone;
    }
    const flightId =
      scheduledFlight.fa_flight_id || `${flightNumber}-${scheduledDeparture.replace(/\D/g, "")}`;

    return {
      type: "success",
      flight: {
        flightNumber,
        flightId,
        origin: scheduledFlight.origin,
        originIATA: scheduledFlight.origin_iata ?? undefined,
        originTimezone,
        originName,
        destination: scheduledFlight.destination,
        destinationIATA: scheduledFlight.destination_iata ?? undefined,
        destinationName,
        destinationCity,
        scheduledDeparture,
        scheduledArrival,
        estimatedArrival,
        actualArrival,
        arrivalTime: arrival.arrivalTime,
        arrivalTimeSource: arrival.arrivalTimeSource,
        status: "Scheduled",
        aircraftType: scheduledFlight.aircraft_type ?? undefined,
        isLive: false,
      },
    };
  }

  private buildAlreadyLandedResult(
    landedFlight: FlightAwareFlightLeg,
    flightNumber: string,
    nextFlightDate: string | null,
  ): InternalFlightResult | null {
    const destinationCode = this.normalizeDestinationCode(
      landedFlight.destination.code_iata,
      landedFlight.destination.code,
    );

    if (!destinationCode || !SUPPORTED_ALREADY_LANDED_DESTINATIONS.has(destinationCode)) {
      return null;
    }

    const landedTime = this.formatLocaleTime(this.getFlightArrivalFields(landedFlight).arrivalTime);

    return {
      type: "alreadyLanded",
      flightNumber,
      landedTime,
      nextFlightDate: nextFlightDate ?? undefined,
    };
  }

  private isLagosDestination(
    destinationIATA: string | undefined,
    destinationICAO: string | undefined,
  ): boolean {
    const code = this.normalizeDestinationCode(destinationIATA, destinationICAO);
    return Boolean(code && SUPPORTED_PICKUP_DESTINATIONS.has(code));
  }

  private async getCachedAirportInfo(code: string): Promise<CachedAirportInfo | undefined> {
    if (!code) {
      return undefined;
    }

    const cached = await this.cacheService.getAirport?.(code);
    if (cached) {
      return cached;
    }

    try {
      const response = await this.httpClient.get<CachedAirportInfo>(
        `/airports/${encodeURIComponent(code)}`,
      );
      const info: CachedAirportInfo = {
        name: response?.data?.name,
        city: response?.data?.city,
        timezone: response?.data?.timezone,
      };
      if (info.name || info.city || info.timezone) {
        await this.cacheService.setAirport?.(code, info);
      }
      return info;
    } catch {
      return undefined;
    }
  }

  private normalizeDestinationCode(
    destinationIATA: string | undefined,
    destinationICAO: string | undefined,
  ): string | undefined {
    const normalizedIata = destinationIATA?.trim().toUpperCase();
    if (normalizedIata) {
      return normalizedIata;
    }
    const normalizedCode = destinationICAO?.trim().toUpperCase();
    return normalizedCode === "DNMM" || normalizedCode === "LOS" ? "LOS" : undefined;
  }

  private getFlightArrivalFields(flight: FlightAwareFlightLeg): {
    scheduledArrival: string;
    estimatedArrival?: string;
    actualArrival?: string;
    arrivalTime: string;
    arrivalTimeSource: ValidatedFlight["arrivalTimeSource"];
  } {
    const scheduledArrival = flight.scheduled_in ?? flight.scheduled_on;
    const estimatedArrival = flight.estimated_in ?? flight.estimated_on ?? undefined;
    const actualArrival = flight.actual_in ?? flight.actual_on ?? undefined;
    const authoritativeArrival = this.resolveArrivalTime(
      scheduledArrival,
      estimatedArrival,
      actualArrival,
    );

    return {
      scheduledArrival,
      estimatedArrival,
      actualArrival,
      ...authoritativeArrival,
    };
  }

  private resolveArrivalTime(
    scheduledArrival: string,
    estimatedArrival?: string,
    actualArrival?: string,
  ): {
    arrivalTime: string;
    arrivalTimeSource: ValidatedFlight["arrivalTimeSource"];
  } {
    if (actualArrival) {
      return { arrivalTime: actualArrival, arrivalTimeSource: "actual" };
    }
    if (estimatedArrival) {
      return { arrivalTime: estimatedArrival, arrivalTimeSource: "estimated" };
    }
    return { arrivalTime: scheduledArrival, arrivalTimeSource: "scheduled" };
  }

  private toLocaleDateString(date: Date): string {
    const formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Africa/Lagos",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    return formatter.format(date); // Returns "YYYY-MM-DD" in Africa/Lagos
  }

  private formatLocaleTime(timeUTC: string): string {
    return new Date(timeUTC).toLocaleTimeString("en-US", {
      timeZone: this.timezone,
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
    });
  }
}
