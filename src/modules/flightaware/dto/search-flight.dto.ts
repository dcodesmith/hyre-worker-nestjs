import { formatInTimeZone } from "date-fns-tz";
import { z } from "zod";
import {
  FLIGHT_NUMBER_REGEX,
  normalizeFlightNumber,
  parseIsoDateOnlyToUtc,
} from "../flightaware.const";

const LAGOS_TIMEZONE = "Africa/Lagos";
const ISO_DATETIME_WITH_TIMEZONE_REGEX =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;

const parseIsoDateToLagosDateOnly = (value: string): string | null => {
  const dateOnlyUtc = parseIsoDateOnlyToUtc(value);
  if (dateOnlyUtc) {
    return value;
  }

  if (!ISO_DATETIME_WITH_TIMEZONE_REGEX.test(value)) {
    return null;
  }

  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime())
    ? null
    : formatInTimeZone(parsed, LAGOS_TIMEZONE, "yyyy-MM-dd");
};

const isValidIsoDate = (value: string): boolean => parseIsoDateToLagosDateOnly(value) !== null;

const getLagosTodayDateOnly = (): string =>
  formatInTimeZone(new Date(), LAGOS_TIMEZONE, "yyyy-MM-dd");

const isPastDate = (value: string): boolean => {
  const dateOnly = parseIsoDateToLagosDateOnly(value);
  return dateOnly !== null && dateOnly < getLagosTodayDateOnly();
};

const isMoreThanOneYearAhead = (value: string): boolean => {
  const dateOnly = parseIsoDateToLagosDateOnly(value);
  if (!dateOnly) {
    return false;
  }

  const today = parseIsoDateOnlyToUtc(getLagosTodayDateOnly());
  const date = parseIsoDateOnlyToUtc(dateOnly);
  if (!today || !date) {
    return false;
  }

  const oneYearFromNow = new Date(today);
  oneYearFromNow.setUTCFullYear(today.getUTCFullYear() + 1);
  return date > oneYearFromNow;
};

export const searchFlightQuerySchema = z.object({
  flightNumber: z
    .string()
    .trim()
    .min(1, "Missing required parameter: flightNumber")
    .transform(normalizeFlightNumber)
    .pipe(
      z
        .string()
        .regex(
          FLIGHT_NUMBER_REGEX,
          "Invalid flight number format. Expected format: 2-3 alphanumeric airline code + 1-5 digits (e.g., BA74, AA123, P47579)",
        ),
    ),
  date: z
    .string()
    .trim()
    .min(1, "Missing required parameter: date")
    .refine(isValidIsoDate, {
      message: "Invalid date format. Expected ISO date string (e.g., 2025-12-25)",
    })
    .refine((value) => !isPastDate(value), {
      message: "Cannot search for flights in the past. Please select a future date.",
    })
    .refine((value) => !isMoreThanOneYearAhead(value), {
      message: "Cannot search for flights more than 1 year in the future",
    }),
});

export type SearchFlightQueryDto = z.infer<typeof searchFlightQuerySchema>;
