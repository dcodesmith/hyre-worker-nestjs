export enum Template {
  BookingStatusUpdate = "bookingStatusUpdate",
  ClientBookingLegStartReminder = "clientBookingLegStartReminder",
  ChauffeurBookingLegStartReminder = "chauffeurBookingLegStartReminder",
  ClientBookingLegEndReminder = "clientBookingLegEndReminder",
  ChauffeurBookingLegEndReminder = "chauffeurBookingLegEndReminder",
  BookingConfirmation = "bookingConfirmation",
  BookingCancellationClient = "bookingCancellationClient",
  BookingCancellationFleetOwner = "bookingCancellationFleetOwner",
  FleetOwnerBookingNotification = "fleetOwnerBookingNotification",
  BookingExtensionConfirmation = "bookingExtensionConfirmation",
  FlightOperationalUpdate = "flightOperationalUpdate",
  PayoutSucceeded = "payoutSucceeded",
  RefundSucceeded = "refundSucceeded",
}

export interface SendWhatsAppMessageInput {
  to: string;
  variables: Record<string, string | number>;
  templateKey: Template;
}
