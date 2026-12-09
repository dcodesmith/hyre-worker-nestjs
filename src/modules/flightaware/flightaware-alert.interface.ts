export interface FlightAlertJobData {
  flightId: string;
  flightNumber: string;
  departureTime: string; // ISO string (Dates are serialised in Redis)
  originCode?: string;
  originTimezone?: string;
  destinationCode?: string;
  destinationIATA?: string;
}

export interface DisableFlightAlertJobData {
  alertId: string;
  flightId?: string;
}
