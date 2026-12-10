import { Template } from "./whatsapp.interface";

export const META_WHATSAPP_TEMPLATE_NAMES: Record<Template, string> = {
  [Template.BookingStatusUpdate]: "booking_status_update",
  [Template.ClientBookingLegStartReminder]: "client_booking_leg_start_reminder",
  [Template.ChauffeurBookingLegStartReminder]: "chauffeur_booking_leg_start_reminder",
  [Template.ClientBookingLegEndReminder]: "client_booking_leg_end_reminder",
  [Template.ChauffeurBookingLegEndReminder]: "chauffeur_booking_leg_end_reminder",
  [Template.BookingConfirmation]: "booking_confirmation",
  [Template.BookingCancellationClient]: "booking_cancellation_client",
  [Template.BookingCancellationFleetOwner]: "booking_cancellation_fleet_owner",
  [Template.FleetOwnerBookingNotification]: "fleet_owner_booking_notification",
  [Template.BookingExtensionConfirmation]: "booking_extension_confirmation",
  [Template.FlightOperationalUpdate]: "flight_operational_update",
  [Template.PayoutSucceeded]: "payout_succeeded",
  [Template.RefundSucceeded]: "refund_succeeded",
};

export const META_WHATSAPP_TEMPLATE_PARAM_COUNTS: Record<Template, number> = {
  [Template.BookingStatusUpdate]: 9,
  [Template.ClientBookingLegStartReminder]: 7,
  [Template.ChauffeurBookingLegStartReminder]: 7,
  [Template.ClientBookingLegEndReminder]: 8,
  [Template.ChauffeurBookingLegEndReminder]: 7,
  [Template.BookingConfirmation]: 7,
  [Template.BookingCancellationClient]: 8,
  [Template.BookingCancellationFleetOwner]: 9,
  [Template.FleetOwnerBookingNotification]: 9,
  [Template.BookingExtensionConfirmation]: 6,
  [Template.FlightOperationalUpdate]: 8,
  [Template.PayoutSucceeded]: 3,
  [Template.RefundSucceeded]: 3,
};
