/**
 * IATA to ICAO airline code mapping for airlines flying to Nigeria
 * Used as fallback when FlightAware doesn't find the flight with IATA code
 */
export const FLIGHT_NUMBER_REGEX = /^(?:[A-Z]{2,3}|[A-Z]\d|\d[A-Z])\d{1,5}$/i;
export const ISO_DATE_ONLY_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;
export const FLIGHT_ALERT_LEAD_WINDOW_MS = 72 * 60 * 60 * 1000;

const FLIGHT_NUMBER_PARTS_REGEX = /^([A-Z]{2,3}|[A-Z]\d|\d[A-Z])(\d{1,5})$/i;

export const parseFlightNumberParts = (
  flightNumber: string,
): { airlineCode: string; flightNumDigits: string } | null => {
  const compact = flightNumber.replace(/\s+/g, "").toUpperCase();
  const match = FLIGHT_NUMBER_PARTS_REGEX.exec(compact);
  if (!match?.[1] || !match[2]) {
    return null;
  }

  return {
    airlineCode: match[1],
    flightNumDigits: match[2].replace(/^0+(?=\d)/, ""),
  };
};

export const normalizeFlightNumber = (value: string): string => {
  const parts = parseFlightNumberParts(value);
  return parts
    ? `${parts.airlineCode}${parts.flightNumDigits}`
    : value.replace(/\s+/g, "").toUpperCase();
};

export const parseIsoDateOnlyToUtc = (value: string): Date | null => {
  const dateOnlyMatch = ISO_DATE_ONLY_REGEX.exec(value);
  if (!dateOnlyMatch) {
    return null;
  }

  const year = Number.parseInt(dateOnlyMatch[1], 10);
  const month = Number.parseInt(dateOnlyMatch[2], 10);
  const day = Number.parseInt(dateOnlyMatch[3], 10);
  const date = new Date(Date.UTC(year, month - 1, day));

  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }

  return date;
};

/** AeroAPI rejects fractional seconds — hireApp parity. */
export const toFlightAwareDateTime = (date: Date): string =>
  date.toISOString().replace(/\.\d{3}Z$/, "Z");

export const IATA_TO_ICAO_MAP: Record<string, string> = {
  // International carriers
  AF: "AFR", // Air France
  AT: "RAM", // Royal Air Maroc
  BA: "BAW", // British Airways
  DL: "DAL", // Delta Air Lines
  DT: "DTA", // TAAG Angola Airlines
  EK: "UAE", // Emirates
  ET: "ETH", // Ethiopian Airlines
  EY: "ETD", // Etihad Airways
  KL: "KLM", // KLM Royal Dutch Airlines
  KQ: "KQA", // Kenya Airways
  LH: "DLH", // Lufthansa
  LX: "SWR", // Swiss International Air Lines
  ME: "MEA", // Middle East Airlines
  MS: "MSR", // EgyptAir
  QR: "QTR", // Qatar Airways
  RJ: "RJA", // Royal Jordanian
  SA: "SAA", // South African Airways
  SN: "BEL", // Brussels Airlines
  SV: "SVA", // Saudi Arabian Airlines
  TK: "THY", // Turkish Airlines
  UA: "UAL", // United Airlines
  VS: "VIR", // Virgin Atlantic
  WB: "RWD", // RwandAir Express
  // African regional carriers
  AW: "AFW", // Africa World Airlines
  HF: "VRE", // Air Cote d'Ivoire
  KP: "SKK", // ASKY Airlines
  // Nigerian carriers
  N2: "NIG", // Aero Contractors
  OF: "OLA", // Overland Airways
  P4: "APK", // Air Peace
  Q9: "GWG", // Green Africa
  QI: "IAN", // Ibom Air
  R4: "RAN", // Rano Air
  UN: "NUA", // United Nigeria Airlines
  VK: "FVJ", // ValueJet
  VM: "NGL", // Max Air
  W3: "ARA", // Arik Air
};
