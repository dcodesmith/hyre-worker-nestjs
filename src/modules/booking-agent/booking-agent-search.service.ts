import { Injectable } from "@nestjs/common";
import type { BookingType } from "@prisma/client";
import { PinoLogger } from "nestjs-pino";
import { toLogError } from "../../common/logging/error-logging.helper";
import {
  getDefaultPickupTime,
  normalizeBookingTimeWindow,
} from "../../shared/booking-time-window.helper";
import type { ExtractedAiSearchParams } from "../ai-search/ai-search.interface";
import { AnalyticsChannel } from "../analytics/analytics-event.schema";
import { calculateLegCount } from "../booking/booking.helper";
import { CarSearchService } from "../car/car-search.service";
import { RatesService } from "../rates/rates.service";
import { StorageService } from "../storage/storage.service";
import { WHATSAPP_CAR_SEARCH_TIMEOUT_MS } from "./booking-agent.const";
import { WhatsAppOperationTimeoutException } from "./booking-agent.error";
import type {
  VehicleSearchAlternative,
  VehicleSearchOption,
  VehicleSearchToolResult,
} from "./booking-agent.interface";
import { VehicleSearchAlternativeRanker } from "./vehicle-search-alternative.ranker";
import {
  normalizeBookingType,
  parseSearchDate,
  VehicleSearchPreconditionPolicy,
} from "./vehicle-search-precondition.policy";
import { VehicleSearchQueryBuilder } from "./vehicle-search-query.builder";

@Injectable()
export class BookingAgentSearchService {
  private readonly maxExactMatches = 3;
  private readonly maxAlternatives = 3;
  private readonly maxSearchCandidates = 10;
  private readonly preconditionPolicy = new VehicleSearchPreconditionPolicy();
  private readonly queryBuilder = new VehicleSearchQueryBuilder(this.maxSearchCandidates);
  private readonly alternativeRanker = new VehicleSearchAlternativeRanker(
    this.maxExactMatches,
    this.maxAlternatives,
  );

  constructor(
    private readonly carSearchService: CarSearchService,
    private readonly ratesService: RatesService,
    private readonly storageService: StorageService,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(BookingAgentSearchService.name);
  }

  async searchVehiclesFromExtracted(
    extracted: ExtractedAiSearchParams,
    interpretation: string,
    excludedOptionId?: string,
  ): Promise<VehicleSearchToolResult> {
    const precondition = this.preconditionPolicy.resolve(extracted);
    if (precondition) {
      this.logger.debug(
        {
          missingField: precondition.missingField,
        },
        "Returning search precondition prompt",
      );
      return {
        interpretation,
        extracted,
        exactMatches: [],
        alternatives: [],
        precondition,
        shouldClarifyBookingType: false,
      };
    }

    const exactQuery = this.queryBuilder.buildExactQuery(extracted);
    const exactResults = await this.withTimeout(
      this.carSearchService.searchCars(exactQuery, {
        channel: AnalyticsChannel.WHATSAPP,
      }),
      "car-search:exact",
      WHATSAPP_CAR_SEARCH_TIMEOUT_MS,
    );
    const exactCandidates = this.excludeOptionId(
      exactResults.cars.map((car) => this.alternativeRanker.mapCarToOption(car)),
      excludedOptionId,
    );
    const exactMatches = this.alternativeRanker.selectExactMatches(exactCandidates, extracted);

    let alternatives: VehicleSearchAlternative[] = [];
    if (exactMatches.length === 0) {
      const alternativeQueries = this.queryBuilder.buildAlternativeQueries(extracted);
      const settledAlternativeResults = await Promise.allSettled(
        alternativeQueries.map(async (query, index) =>
          this.withTimeout(
            this.carSearchService.searchCars(query),
            `car-search:alternative:${index + 1}`,
            WHATSAPP_CAR_SEARCH_TIMEOUT_MS,
          ),
        ),
      );
      const alternativeResults = settledAlternativeResults.flatMap((result, index) => {
        if (result.status === "fulfilled") {
          return [result.value];
        }
        const operation = `car-search:alternative:${index + 1}`;
        this.logger.warn(
          {
            operation,
            err: toLogError(result.reason),
          },
          "Alternative car search query failed",
        );
        return [];
      });
      const alternativeCandidates = this.excludeOptionId(
        alternativeResults.flatMap((result) =>
          result.cars.map((car) => this.alternativeRanker.mapCarToOption(car)),
        ),
        excludedOptionId,
      );
      alternatives = this.alternativeRanker.rankAlternatives(
        [...exactCandidates, ...alternativeCandidates],
        extracted,
      );
    }

    const vatRatePercent = await this.resolveVatRatePercent();
    const enrichedExactMatches = exactMatches.map((option) =>
      this.applyEstimate(option, extracted, vatRatePercent),
    );
    const enrichedAlternatives = alternatives.map((option) =>
      this.applyEstimate(option, extracted, vatRatePercent),
    );
    const [exactMatchesWithImages, alternativesWithImages] = await Promise.all([
      Promise.all(enrichedExactMatches.map((option) => this.withWhatsAppImage(option))),
      Promise.all(enrichedAlternatives.map((option) => this.withWhatsAppImage(option))),
    ]);

    return {
      interpretation,
      extracted,
      exactMatches: exactMatchesWithImages.map((option) => ({
        ...option,
        ...(exactResults.searchId && { searchId: exactResults.searchId }),
      })),
      alternatives: alternativesWithImages.map((option) => ({
        ...option,
        ...(exactResults.searchId && { searchId: exactResults.searchId }),
      })),
      precondition: null,
      shouldClarifyBookingType: false,
    };
  }

  private async withWhatsAppImage<T extends VehicleSearchOption>(option: T): Promise<T> {
    if (!option.imageUrl) {
      return option;
    }
    try {
      return {
        ...option,
        imageUrl: await this.withTimeout(
          this.storageService.ensurePublicJpeg(option.imageUrl),
          `vehicle-image:${option.id}`,
          WHATSAPP_CAR_SEARCH_TIMEOUT_MS,
        ),
      };
    } catch (error) {
      this.logger.warn(
        {
          vehicleId: option.id,
          err: toLogError(error),
        },
        "Failed to prepare WhatsApp vehicle image",
      );
      return { ...option, imageUrl: null };
    }
  }

  private excludeOptionId<T extends { id: string }>(options: T[], excludedOptionId?: string): T[] {
    if (!excludedOptionId) {
      return options;
    }
    return options.filter((option) => option.id !== excludedOptionId);
  }

  private async withTimeout<T>(
    promise: Promise<T>,
    operation: string,
    timeoutMs: number,
  ): Promise<T> {
    let timeoutHandle: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timeoutHandle = setTimeout(() => {
            reject(new WhatsAppOperationTimeoutException(operation, timeoutMs));
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
    }
  }

  private async resolveVatRatePercent(): Promise<number> {
    try {
      const rates = await this.ratesService.getRates();
      return rates.vatRatePercent.toNumber();
    } catch (error) {
      this.logger.warn(
        {
          error: error instanceof Error ? error.message : String(error),
        },
        "Failed to resolve VAT rate for search estimate",
      );
      return 0;
    }
  }

  private applyEstimate<T extends VehicleSearchAlternative>(
    option: T,
    extracted: ExtractedAiSearchParams,
    vatRatePercent: number,
  ): T;
  private applyEstimate<
    T extends { rates: VehicleSearchToolResult["exactMatches"][number]["rates"] },
  >(option: T, extracted: ExtractedAiSearchParams, vatRatePercent: number): T;
  private applyEstimate<
    T extends {
      rates: {
        day: number;
        night: number | null;
        fullDay: number | null;
        airportPickup: number | null;
      };
    },
  >(option: T, extracted: ExtractedAiSearchParams, vatRatePercent: number): T {
    const bookingType = normalizeBookingType(extracted.bookingType) ?? "DAY";
    const quantity = this.resolveEstimatedQuantity(extracted, bookingType);
    const ratePerUnit = this.resolveRatePerUnit(option.rates, bookingType);
    const subtotal = Math.max(0, Math.round(ratePerUnit * quantity));
    const vatAmount = Math.max(0, Math.round((subtotal * vatRatePercent) / 100));
    const total = subtotal + vatAmount;
    return {
      ...option,
      estimatedSubtotal: subtotal,
      estimatedVatAmount: vatAmount,
      estimatedTotalInclVat: total,
      estimateBasis: `${quantity} ${bookingType} ${quantity > 1 ? "legs" : "leg"}`,
    };
  }

  /**
   * Calculate the estimated number of legs for price estimation.
   * Uses the shared calculateLegCount helper from booking module to ensure
   * consistency between estimates and actual booking creation.
   */
  private resolveEstimatedQuantity(
    extracted: ExtractedAiSearchParams,
    bookingType: BookingType,
  ): number {
    const fromDate = parseSearchDate(extracted.from);
    const toDate = parseSearchDate(extracted.to);
    if (!fromDate || !toDate) {
      return 1;
    }
    const pickupTime = extracted.pickupTime ?? getDefaultPickupTime(bookingType);
    const { startDate, endDate } = normalizeBookingTimeWindow({
      bookingType,
      startDate: fromDate,
      endDate: toDate,
      pickupTime,
    });
    return calculateLegCount(bookingType, startDate, endDate);
  }

  private resolveRatePerUnit(
    rates: {
      day: number;
      night: number | null;
      fullDay: number | null;
      airportPickup: number | null;
    },
    bookingType: "DAY" | "NIGHT" | "FULL_DAY" | "AIRPORT_PICKUP",
  ): number {
    switch (bookingType) {
      case "NIGHT":
        return rates.night ?? rates.day;
      case "FULL_DAY":
        return rates.fullDay ?? rates.day;
      case "AIRPORT_PICKUP":
        return rates.airportPickup ?? rates.day;
      default:
        return rates.day;
    }
  }
}
