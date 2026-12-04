import { createHash, randomUUID } from "node:crypto";
import { Injectable } from "@nestjs/common";
import {
  BookingType,
  CarApprovalStatus,
  ChauffeurApprovalStatus,
  Prisma,
  type ServiceTier,
  Status,
  type VehicleType,
} from "@prisma/client";
import { PinoLogger } from "nestjs-pino";
import { validate as isUuid } from "uuid";
import { toLogError } from "../../common/logging/error-logging.helper";
import { buildBookingConflictQueryInterval } from "../../shared/availability-buffer.helper";
import { normalizeBookingTimeWindow } from "../../shared/booking-time-window.helper";
import type {
  AvailabilitySearchFilters,
  SearchAnalyticsContext,
} from "../analytics/analytics.interface";
import { ANALYTICS_MARKET, AvailabilitySearchOutcome } from "../analytics/analytics-event.schema";
import { AnalyticsIngestionService } from "../analytics/analytics-ingestion.service";
import { BLOCKING_BOOKING_STATUSES } from "../booking/booking.const";
import { capacityExhaustedFleetOwnersQuery } from "../booking/booking-chauffeur-availability";
import { DatabaseService } from "../database/database.service";
import { CarException, CarFetchFailedException, CarNotFoundException } from "./car.error";
import type {
  AvailabilityInterval,
  CarRateField,
  PreparedSearchAnalytics,
  PrepareSearchAnalyticsParams,
} from "./car.interface";
import { CarPromotionEnrichmentService } from "./car-promotion.enrichment";
import { CarRatingsEnrichmentService } from "./car-ratings.enrichment";
import type {
  CarSearchQueryDto,
  CarSearchResponseDto,
  CarSearchSort,
  MappedQueryFilters,
  PublicCarDetailDto,
  SearchFacetsDto,
} from "./dto/car-search.dto";
import { mapQueryToFilters } from "./dto/car-search.dto";

@Injectable()
export class CarSearchService {
  constructor(
    private readonly databaseService: DatabaseService,
    private readonly analyticsIngestionService: AnalyticsIngestionService,
    private readonly carPromotionEnrichmentService: CarPromotionEnrichmentService,
    private readonly carRatingsEnrichmentService: CarRatingsEnrichmentService,
    private readonly logger: PinoLogger,
  ) {
    this.logger.setContext(CarSearchService.name);
  }

  /**
   * Parses search query params, applying free-text mapping if needed.
   * Returns resolved filters with any mapped values from the query string.
   */
  private parseSearchFilters(query: CarSearchQueryDto): {
    serviceTiers: ServiceTier[];
    vehicleTypes: VehicleType[];
    makes: string[];
    makeModelQuery: string | null;
  } {
    const serviceTiers = [...(query.serviceTier ?? [])];
    const vehicleTypes = [...(query.vehicleType ?? [])];
    const makes = query.make ?? [];
    let makeModelQuery: string | null = null;

    // Free-text query only contributes when no explicit type/tier filters are set.
    if (query.q && serviceTiers.length === 0 && vehicleTypes.length === 0) {
      const mapped: MappedQueryFilters = mapQueryToFilters(query.q);
      if (mapped.vehicleType) vehicleTypes.push(mapped.vehicleType);
      if (mapped.serviceTier) serviceTiers.push(mapped.serviceTier);
      makeModelQuery = mapped.remainingQuery?.trim() || null;
    }

    // If nothing mapped, fall back to searching make/model with the raw query.
    if (query.q && serviceTiers.length === 0 && vehicleTypes.length === 0 && !makeModelQuery) {
      makeModelQuery = query.q.trim();
    }

    return { serviceTiers, vehicleTypes, makes, makeModelQuery };
  }

  private static readonly RATE_FIELD_BY_BOOKING_TYPE: Record<BookingType, CarRateField> = {
    [BookingType.DAY]: "dayRate",
    [BookingType.NIGHT]: "nightRate",
    [BookingType.FULL_DAY]: "fullDayRate",
    [BookingType.AIRPORT_PICKUP]: "airportPickupRate",
  };

  private buildOrderBy(
    sort: CarSearchSort | undefined,
    rateField: CarRateField,
  ): Prisma.CarOrderByWithRelationInput[] {
    switch (sort) {
      case "PRICE_ASC":
        return [{ [rateField]: { sort: "asc", nulls: "last" } }, { id: "asc" }];
      case "PRICE_DESC":
        return [{ [rateField]: { sort: "desc", nulls: "last" } }, { id: "asc" }];
      case "NEWEST":
        return [{ year: "desc" }, { [rateField]: { sort: "asc", nulls: "last" } }, { id: "asc" }];
      default:
        return [{ updatedAt: "desc" }, { dayRate: "asc" }, { id: "asc" }];
    }
  }

  /** Base visibility: cars that are publicly listable regardless of user filters. */
  private buildBaseVisibilityWhere(fleetOwnersToExclude: string[]): Prisma.CarWhereInput {
    return {
      ...(fleetOwnersToExclude.length > 0 && {
        ownerId: { notIn: fleetOwnersToExclude },
      }),
      status: { in: [Status.AVAILABLE, Status.BOOKED] },
      approvalStatus: CarApprovalStatus.APPROVED,
      owner: { fleetOwnerStatus: "APPROVED", hasOnboarded: true },
    };
  }

  /** A car is "on promotion" via its own active promo or its owner's fleet-wide one. */
  private buildDealsOnlyWhere(referenceDate: Date): Prisma.CarWhereInput {
    // ponytail: inlines PromotionService.activeAtWhere (the canonical active-window
    // predicate). Unify into a shared export if a third copy of this appears.
    const active = {
      isActive: true,
      startDate: { lte: referenceDate },
      endDate: { gt: referenceDate },
    };
    return {
      OR: [
        { promotions: { some: active } },
        { owner: { promotions: { some: { ...active, carId: null } } } },
      ],
    };
  }

  /**
   * Builds Prisma where clause for car search
   */
  private buildWhereClause(
    params: {
      serviceTiers: ServiceTier[];
      vehicleTypes: VehicleType[];
      makes: string[];
      minPrice: number | undefined;
      maxPrice: number | undefined;
      minCapacity: number | undefined;
      fuelIncluded: boolean | undefined;
      dealsOnly: boolean | undefined;
      color: string | undefined;
      model: string | undefined;
      makeModelQuery: string | null;
      rateField: CarRateField;
      referenceDate: Date;
    },
    fleetOwnersToExclude: string[],
  ): Prisma.CarWhereInput {
    const hasPriceFilter = params.minPrice !== undefined || params.maxPrice !== undefined;

    const andClauses: Prisma.CarWhereInput[] = [
      this.buildBaseVisibilityWhere(fleetOwnersToExclude),
      {
        ...(params.serviceTiers.length > 0 && { serviceTier: { in: params.serviceTiers } }),
        ...(params.vehicleTypes.length > 0 && { vehicleType: { in: params.vehicleTypes } }),
        ...(params.minCapacity !== undefined && {
          passengerCapacity: { gte: params.minCapacity },
        }),
        ...(params.fuelIncluded && { pricingIncludesFuel: true }),
        ...(hasPriceFilter && {
          [params.rateField]: {
            ...(params.minPrice !== undefined && { gte: params.minPrice }),
            ...(params.maxPrice !== undefined && { lte: params.maxPrice }),
          },
        }),
        ...(params.color && {
          color: { contains: params.color, mode: Prisma.QueryMode.insensitive },
        }),
        ...(params.model && {
          model: { contains: params.model, mode: Prisma.QueryMode.insensitive },
        }),
        ...(params.makeModelQuery && {
          OR: [
            { make: { contains: params.makeModelQuery, mode: Prisma.QueryMode.insensitive } },
            { model: { contains: params.makeModelQuery, mode: Prisma.QueryMode.insensitive } },
          ],
        }),
      },
      // Separate AND entry so the makes OR doesn't collide with makeModelQuery's OR.
      // Selected makes come from the facet list, so match exactly (case-insensitive)
      // rather than substring — "BMW" must not also pull in "BMW X".
      ...(params.makes.length > 0
        ? [
            {
              OR: params.makes.map((make) => ({
                make: { equals: make, mode: Prisma.QueryMode.insensitive },
              })),
            },
          ]
        : []),
      ...(params.dealsOnly ? [this.buildDealsOnlyWhere(params.referenceDate)] : []),
    ];

    return { AND: andClauses };
  }

  /**
   * Aggregates facet data (make counts + price bounds) over base visibility only,
   * so all options stay visible regardless of the user's current selections.
   */
  private async getSearchFacets(
    baseWhere: Prisma.CarWhereInput,
    rateField: CarRateField,
  ): Promise<SearchFacetsDto> {
    const [makeGroups, priceAggregate] = await Promise.all([
      this.databaseService.car.groupBy({
        by: ["make"],
        where: baseWhere,
        _count: { _all: true },
      }),
      this.databaseService.car.aggregate({
        where: baseWhere,
        _min: { dayRate: true, nightRate: true, fullDayRate: true, airportPickupRate: true },
        _max: { dayRate: true, nightRate: true, fullDayRate: true, airportPickupRate: true },
      }),
    ]);

    // Merge dirty values like "Toyota " and "Toyota" into a single entry.
    const makeMap = new Map<string, { name: string; count: number }>();
    for (const group of makeGroups) {
      const name = group.make.trim();
      if (!name) continue;
      const key = name.toLowerCase();
      const existing = makeMap.get(key);
      if (existing) {
        existing.count += group._count._all;
      } else {
        makeMap.set(key, { name, count: group._count._all });
      }
    }

    const makes = [...makeMap.values()].sort(
      (a, b) => b.count - a.count || a.name.localeCompare(b.name),
    );

    return {
      makes,
      price: {
        min: priceAggregate._min[rateField] ?? 0,
        max: priceAggregate._max[rateField] ?? 0,
      },
    };
  }

  private async getUnavailableFleetOwners(interval: AvailabilityInterval): Promise<string[]> {
    const { bufferedStart, bufferedEnd } = buildBookingConflictQueryInterval(interval);
    const bookingConflict = {
      deletedAt: null,
      status: {
        in: [...BLOCKING_BOOKING_STATUSES],
      },
      startDate: { lt: bufferedEnd },
      endDate: { gt: bufferedStart },
    } satisfies Prisma.BookingWhereInput;
    const [unavailableOwners, capacityExhaustedOwners] = await Promise.all([
      this.databaseService.user.findMany({
        where: {
          cars: { some: {} },
          NOT: {
            OR: [
              {
                isOwnerDriver: true,
                chauffeurApprovalStatus: ChauffeurApprovalStatus.APPROVED,
                chauffeurDisabledAt: null,
                bookingsAsChauffeur: { none: bookingConflict },
              },
              {
                chauffeurs: {
                  some: {
                    chauffeurApprovalStatus: ChauffeurApprovalStatus.APPROVED,
                    chauffeurDisabledAt: null,
                    bookingsAsChauffeur: { none: bookingConflict },
                  },
                },
              },
            ],
          },
        },
        select: { id: true },
        distinct: ["id"],
      }),
      this.databaseService.$queryRaw<Array<{ id: string }>>(
        capacityExhaustedFleetOwnersQuery(interval),
      ),
    ]);

    const ownerIds = [
      ...new Set([
        ...unavailableOwners.map((owner) => owner.id),
        ...capacityExhaustedOwners.map((owner) => owner.id),
      ]),
    ];

    this.logger.debug(
      {
        unavailableOwners: ownerIds.length,
        startDate: interval.startDate.toISOString(),
        endDate: interval.endDate.toISOString(),
      },
      "Computed unavailable fleet owners",
    );

    return ownerIds;
  }

  private buildRequestedAvailabilityInterval(
    query: CarSearchQueryDto,
  ): AvailabilityInterval | null {
    if (!query.from || !query.to || !query.bookingType) {
      return null;
    }

    const normalized = normalizeBookingTimeWindow({
      bookingType: query.bookingType,
      startDate: query.from,
      endDate: query.to,
      pickupTime: query.pickupTime,
    });

    // Keep airport pickup search usable when only date-level bounds are provided.
    if (
      query.bookingType === BookingType.AIRPORT_PICKUP &&
      normalized.endDate.getTime() <= normalized.startDate.getTime()
    ) {
      return {
        startDate: normalized.startDate,
        endDate: new Date(normalized.startDate.getTime() + 3 * 60 * 60 * 1000),
      };
    }

    return normalized;
  }

  private applyAvailabilityExclusionToWhere(
    whereClause: Prisma.CarWhereInput,
    interval: AvailabilityInterval | null,
  ): Prisma.CarWhereInput {
    if (!interval) {
      return whereClause;
    }

    const { bufferedStart, bufferedEnd } = buildBookingConflictQueryInterval(interval);
    return {
      AND: [
        whereClause,
        {
          bookings: {
            none: {
              deletedAt: null,
              status: { in: [...BLOCKING_BOOKING_STATUSES] },
              startDate: { lt: bufferedEnd },
              endDate: { gt: bufferedStart },
            },
          },
        },
      ],
    };
  }

  private prepareSearchAnalytics({
    query,
    context,
    interval,
    vehicleTypes,
    serviceTiers,
    occurredAt,
  }: PrepareSearchAnalyticsParams): PreparedSearchAnalytics | null {
    if (!context || query.countOnly || !query.bookingType || !interval) {
      return null;
    }

    const filters: AvailabilitySearchFilters = {
      bookingType: query.bookingType,
      vehicleTypes,
      serviceTiers,
      from: interval.startDate.toISOString(),
      to: interval.endDate.toISOString(),
      pickupTime: query.pickupTime ?? null,
      minPrice: query.minPrice ?? null,
      maxPrice: query.maxPrice ?? null,
      minCapacity: query.minCapacity ?? null,
      fuelIncluded: query.fuelIncluded ?? null,
      dealsOnly: query.dealsOnly ?? null,
    };

    return {
      context: {
        ...context,
        searchId: context.searchId && isUuid(context.searchId) ? context.searchId : randomUUID(),
      },
      occurredAt,
      filters,
      filterFingerprint: createHash("sha256").update(JSON.stringify(filters)).digest("hex"),
    };
  }

  /**
   * Main search method - fetches cars matching the query and filters by availability.
   */
  async searchCars(
    query: CarSearchQueryDto,
    analyticsContext?: SearchAnalyticsContext,
  ): Promise<CarSearchResponseDto> {
    const startTime = Date.now();
    const occurredAt = new Date();
    let preparedAnalytics: PreparedSearchAnalytics | null = null;

    try {
      // Parse filters from query
      const { serviceTiers, vehicleTypes, makes, makeModelQuery } = this.parseSearchFilters(query);
      const rateField = query.bookingType
        ? CarSearchService.RATE_FIELD_BY_BOOKING_TYPE[query.bookingType]
        : "dayRate";
      // One reference date drives both the deals-only filter and promotion enrichment,
      // so a dated search never disagrees with itself about which promos are active.
      const referenceDate = query.from ?? new Date();

      // Check if we have all required params for exact availability filtering
      const canFilterByAvailability = Boolean(query.from && query.to && query.bookingType);

      const availabilityInterval = canFilterByAvailability
        ? this.buildRequestedAvailabilityInterval(query)
        : null;
      preparedAnalytics = this.prepareSearchAnalytics({
        query,
        context: analyticsContext,
        interval: availabilityInterval,
        vehicleTypes,
        serviceTiers,
        occurredAt,
      });
      const dayInterval = query.from
        ? {
            startDate: new Date(
              Date.UTC(
                query.from.getUTCFullYear(),
                query.from.getUTCMonth(),
                query.from.getUTCDate(),
              ),
            ),
            endDate: new Date(
              Date.UTC(
                query.from.getUTCFullYear(),
                query.from.getUTCMonth(),
                query.from.getUTCDate() + 1,
              ),
            ),
          }
        : null;
      const chauffeurInterval = availabilityInterval ?? dayInterval;
      const fleetOwnersToExclude = chauffeurInterval
        ? await this.getUnavailableFleetOwners(chauffeurInterval)
        : [];

      // Build where clause
      const whereParams = {
        serviceTiers,
        vehicleTypes,
        makes,
        minPrice: query.minPrice,
        maxPrice: query.maxPrice,
        minCapacity: query.minCapacity,
        fuelIncluded: query.fuelIncluded,
        dealsOnly: query.dealsOnly,
        color: query.color,
        model: query.model,
        makeModelQuery,
        rateField,
        referenceDate,
      };
      const whereClause = this.buildWhereClause(whereParams, fleetOwnersToExclude);
      const searchWhereClause = this.applyAvailabilityExclusionToWhere(
        whereClause,
        availabilityInterval,
      );

      const filters = {
        serviceTiers,
        vehicleTypes,
        bookingType: query.bookingType ?? null,
      };

      // Lightweight count-only mode for the filter panel's live "Show N vehicles".
      if (query.countOnly) {
        const total = await this.databaseService.car.count({ where: searchWhereClause });
        return {
          cars: [],
          filters,
          facets: null,
          pagination: {
            page: query.page,
            limit: query.limit,
            total,
            totalPages: Math.ceil(total / query.limit),
            hasNextPage: false,
            hasPreviousPage: false,
          },
        };
      }

      // Pagination setup
      const take = query.limit;
      const skip = (query.page - 1) * query.limit;

      const [totalCount, cars, facets] = await Promise.all([
        this.databaseService.car.count({ where: searchWhereClause }),
        this.databaseService.car.findMany({
          where: searchWhereClause,
          select: {
            id: true,
            publicRef: true,
            ownerId: true,
            make: true,
            model: true,
            year: true,
            color: true,
            dayRate: true,
            nightRate: true,
            fullDayRate: true,
            airportPickupRate: true,
            passengerCapacity: true,
            pricingIncludesFuel: true,
            vehicleType: true,
            serviceTier: true,
            createdAt: true,
            // hireApp parity: an approved car shows all its images regardless of
            // per-image status. The car is already gated on approvalStatus above.
            images: {
              select: { url: true },
              orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }],
              take: 4,
            },
            owner: { select: { username: true, name: true } },
          },
          orderBy: this.buildOrderBy(query.sort, rateField),
          skip,
          take,
        }),
        this.getSearchFacets(this.buildBaseVisibilityWhere(fleetOwnersToExclude), rateField),
      ]);
      const carsWithPromotion = await this.carPromotionEnrichmentService.enrichCarsWithPromotion({
        cars,
        referenceDate,
        failureMessage: "Failed to enrich search results with promotions",
      });
      const carsWithRatings = await this.carRatingsEnrichmentService.enrichCarsWithRatings({
        cars: carsWithPromotion,
        failureMessage: "Failed to enrich search results with ratings",
      });

      const enrichedCars = carsWithRatings.map(({ ownerId: _ownerId, ...car }) => car);

      // Calculate pagination
      const totalPages = Math.ceil(totalCount / query.limit);
      const hasNextPage = query.page < totalPages;
      const hasPreviousPage = query.page > 1;

      const totalTime = Date.now() - startTime;
      this.logger.info(
        {
          totalTimeMs: totalTime,
          totalCount,
          returnedCount: cars.length,
          page: query.page,
        },
        "Search completed",
      );

      let filterMatchCount: number | null = null;
      let analyticsOutcome: (typeof AvailabilitySearchOutcome)[keyof typeof AvailabilitySearchOutcome] =
        AvailabilitySearchOutcome.MATCHES_FOUND;
      if (preparedAnalytics && totalCount === 0) {
        try {
          filterMatchCount = await this.databaseService.car.count({
            where: this.buildWhereClause(whereParams, []),
          });
          analyticsOutcome =
            filterMatchCount === 0
              ? AvailabilitySearchOutcome.NO_MATCH_FILTERS
              : AvailabilitySearchOutcome.NO_MATCH_AVAILABILITY;
        } catch (error) {
          analyticsOutcome = AvailabilitySearchOutcome.NO_MATCH_UNCLASSIFIED;
          this.logger.warn(
            { err: toLogError(error) },
            "Failed to classify empty availability search",
          );
        }
      }

      if (preparedAnalytics) {
        await this.analyticsIngestionService.recordAvailabilitySearchCompleted({
          context: preparedAnalytics.context,
          occurredAt: preparedAnalytics.occurredAt,
          payload: {
            filters: preparedAnalytics.filters,
            filterFingerprint: preparedAnalytics.filterFingerprint,
            resultCount: totalCount,
            filterMatchCount,
            outcome: analyticsOutcome,
            market: ANALYTICS_MARKET,
          },
        });
      }

      return {
        cars: enrichedCars,
        filters,
        facets,
        pagination: {
          page: query.page,
          limit: query.limit,
          total: totalCount,
          totalPages,
          hasNextPage,
          hasPreviousPage,
        },
        ...(preparedAnalytics ? { searchId: preparedAnalytics.context.searchId } : {}),
      };
    } catch (error) {
      if (preparedAnalytics) {
        await this.analyticsIngestionService.recordAvailabilitySearchFailed({
          context: preparedAnalytics.context,
          occurredAt: preparedAnalytics.occurredAt,
          payload: {
            filters: preparedAnalytics.filters,
            filterFingerprint: preparedAnalytics.filterFingerprint,
            errorCode: "SEARCH_EXECUTION_FAILED",
            market: ANALYTICS_MARKET,
          },
        });
      }
      if (error instanceof CarException) {
        throw error;
      }
      this.logger.error(
        {
          err: toLogError(error),
        },
        "Search failed",
      );
      throw new CarFetchFailedException();
    }
  }

  /**
   * Fetches a single car by ID for public display.
   * Only returns approved cars from approved fleet owners.
   */
  async getPublicCarById(carId: string, referenceDate?: Date): Promise<PublicCarDetailDto> {
    return this.getPublicCar({ id: carId }, referenceDate, { carId });
  }

  async getPublicCarByRef(publicRef: string, referenceDate?: Date): Promise<PublicCarDetailDto> {
    return this.getPublicCar({ publicRef }, referenceDate, { publicRef });
  }

  private async getPublicCar(
    identity: Pick<Prisma.CarWhereInput, "id" | "publicRef">,
    referenceDate: Date | undefined,
    logContext: { carId: string } | { publicRef: string },
  ): Promise<PublicCarDetailDto> {
    try {
      const car = await this.databaseService.car.findFirst({
        where: {
          ...identity,
          status: { in: [Status.AVAILABLE, Status.BOOKED] },
          approvalStatus: CarApprovalStatus.APPROVED,
          owner: { fleetOwnerStatus: "APPROVED", hasOnboarded: true },
        },
        select: {
          id: true,
          publicRef: true,
          ownerId: true,
          make: true,
          model: true,
          year: true,
          color: true,
          dayRate: true,
          hourlyRate: true,
          nightRate: true,
          fullDayRate: true,
          airportPickupRate: true,
          fuelUpgradeRate: true,
          passengerCapacity: true,
          pricingIncludesFuel: true,
          vehicleType: true,
          serviceTier: true,
          createdAt: true,
          // hireApp parity: an approved car shows all its images regardless of
          // per-image status. The car is already gated on approvalStatus above.
          images: {
            select: { url: true },
            orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }],
          },
          owner: { select: { username: true, name: true } },
        },
      });

      if (!car) {
        throw new CarNotFoundException();
      }

      const carWithPromotion = await this.carPromotionEnrichmentService.enrichCarWithPromotion({
        car,
        referenceDate: referenceDate ?? new Date(),
        failureMessage: "Failed to enrich public car with promotion",
      });
      const [carWithRatings] = await this.carRatingsEnrichmentService.enrichCarsWithRatings({
        cars: [carWithPromotion],
        failureMessage: "Failed to enrich public car with ratings",
      });
      const { ownerId: _ownerId, ...publicCar } = carWithRatings;

      return publicCar;
    } catch (error) {
      if (error instanceof CarException) {
        throw error;
      }
      this.logger.error(
        {
          ...logContext,
          err: toLogError(error),
        },
        "Failed to fetch public car",
      );
      throw new CarFetchFailedException();
    }
  }
}
