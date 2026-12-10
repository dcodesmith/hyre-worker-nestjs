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
import { MAX_VEHICLE_GALLERY_PHOTOS } from "./conversation/conversation.const";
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
    const exactMatchesWithImages = await this.prepareWhatsAppImages(enrichedExactMatches);
    const alternativesWithImages = await this.prepareWhatsAppImages(enrichedAlternatives);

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

  /**
   * Prepares WhatsApp-safe JPEGs sequentially (hero photos first, then extra gallery
   * photos) so a multi-car search never exceeds StorageService's concurrent JPEG
   * conversion cap.
   */
  private async prepareWhatsAppImages<T extends VehicleSearchOption>(options: T[]): Promise<T[]> {
    const candidatesByOption = options.map((option) =>
      Array.from(
        new Set(
          (option.imageUrls?.length ? option.imageUrls : option.imageUrl ? [option.imageUrl] : [])
            .map((url) => url.trim())
            .filter(Boolean),
        ),
      ).slice(0, MAX_VEHICLE_GALLERY_PHOTOS),
    );
    const preparedByOption: string[][] = options.map(() => []);
    const nextCandidateIndex: number[] = options.map(() => 0);

    // Pass 1: prioritize each vehicle's first working image so the carousel hero is ready first.
    for (const [optionIndex, option] of options.entries()) {
      const candidates = candidatesByOption[optionIndex] ?? [];
      for (let imageIndex = 0; imageIndex < candidates.length; imageIndex += 1) {
        nextCandidateIndex[optionIndex] = imageIndex + 1;
        const prepared = await this.prepareSingleWhatsAppImage(
          option.id,
          candidates[imageIndex],
          imageIndex,
        );
        if (prepared) {
          preparedByOption[optionIndex]?.push(prepared);
          break;
        }
      }
    }

    // Pass 2: prepare remaining gallery photos (used when the customer taps "More Photos").
    for (const [optionIndex, option] of options.entries()) {
      const candidates = candidatesByOption[optionIndex] ?? [];
      const alreadyPrepared = new Set(preparedByOption[optionIndex] ?? []);
      const startIndex = nextCandidateIndex[optionIndex] ?? candidates.length;
      for (let imageIndex = startIndex; imageIndex < candidates.length; imageIndex += 1) {
        const prepared = await this.prepareSingleWhatsAppImage(
          option.id,
          candidates[imageIndex],
          imageIndex,
        );
        if (prepared && !alreadyPrepared.has(prepared)) {
          alreadyPrepared.add(prepared);
          preparedByOption[optionIndex]?.push(prepared);
        }
      }
    }

    return options.map((option, index) => {
      const candidates = candidatesByOption[index] ?? [];
      if (candidates.length === 0) {
        return option;
      }
      const preparedUrls = preparedByOption[index] ?? [];
      return {
        ...option,
        imageUrl: preparedUrls[0] ?? null,
        imageUrls: preparedUrls,
      };
    });
  }

  private async prepareSingleWhatsAppImage(
    vehicleId: string,
    url: string,
    imageIndex: number,
  ): Promise<string | null> {
    try {
      return await this.withTimeout(
        this.storageService.ensurePublicJpeg(url),
        `vehicle-image:${vehicleId}:${imageIndex}`,
        WHATSAPP_CAR_SEARCH_TIMEOUT_MS,
      );
    } catch (error) {
      this.logger.warn(
        {
          vehicleId,
          imageIndex,
          err: toLogError(error),
        },
        "Failed to prepare WhatsApp vehicle image",
      );
      return null;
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
