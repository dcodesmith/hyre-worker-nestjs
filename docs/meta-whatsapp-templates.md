# Meta WhatsApp Cloud API — Transactional Utility Templates

Create these **13 Utility templates** in **Meta Business Manager → WhatsApp Manager → Message Templates** using exact snake_case names, category **`UTILITY`**, and language **`en`** (matching `META_WHATSAPP_TEMPLATE_LANGUAGE`, default `en`).

All variable slots (`{{1}}` .. `{{N}}`) correspond 1-to-1 with `src/modules/notification/template-mappers/*.ts`.

---

## 1. `booking_confirmation`
- **Recipient:** Customer
- **Variables (7):** `{{1}}` Customer name, `{{2}}` Car name, `{{3}}` Start date/time, `{{4}}` End date/time, `{{5}}` Pickup location, `{{6}}` Drop-off location, `{{7}}` Total amount
- **Body:**
  > Hi {{1}}, your Tripdly booking for {{2}} is confirmed.
  >
  > Start: {{3}}
  > End: {{4}}
  > Pickup: {{5}}
  > Drop-off: {{6}}
  > Total paid: {{7}}
  >
  > Thank you for choosing Tripdly.

## 2. `booking_status_update`
- **Recipient:** Customer or Chauffeur *(Chauffeur receives `N/A` for `{{9}}`)*
- **Variables (9):** `{{1}}` Recipient name, `{{2}}` Car name, `{{3}}` Update headline (e.g. `been updated` / `been assigned a chauffeur`), `{{4}}` Status, `{{5}}` Start date/time, `{{6}}` End date/time, `{{7}}` Pickup location, `{{8}}` Drop-off location, `{{9}}` Total amount (`N/A` for chauffeurs)
- **Body:**
  > Hi {{1}}, your Tripdly booking for {{2}} has {{3}} (status: {{4}}).
  >
  > Start: {{5}}
  > End: {{6}}
  > Pickup: {{7}}
  > Drop-off: {{8}}
  > Amount: {{9}}
  >
  > Open the Tripdly app or website for full booking details.

## 3. `client_booking_leg_start_reminder`
- **Recipient:** Customer (1 hour before trip leg starts)
- **Variables (7):** `{{1}}` Customer name, `{{2}}` Car name, `{{3}}` Leg start time, `{{4}}` Leg end time, `{{5}}` Pickup location, `{{6}}` Drop-off location, `{{7}}` Chauffeur name
- **Body:**
  > Hi {{1}}, reminder that your Tripdly ride ({{2}}) starts in about 1 hour.
  >
  > Time: {{3}} - {{4}}
  > Pickup: {{5}}
  > Drop-off: {{6}}
  > Chauffeur: {{7}}
  >
  > Safe travels with Tripdly.

## 4. `chauffeur_booking_leg_start_reminder`
- **Recipient:** Chauffeur (1 hour before trip leg starts)
- **Variables (7):** `{{1}}` Chauffeur name, `{{2}}` Car name, `{{3}}` Leg start time, `{{4}}` Leg end time, `{{5}}` Pickup location, `{{6}}` Drop-off location, `{{7}}` Customer name
- **Body:**
  > Hi {{1}}, reminder that your assigned Tripdly trip ({{2}}) starts in about 1 hour.
  >
  > Time: {{3}} - {{4}}
  > Pickup: {{5}}
  > Drop-off: {{6}}
  > Passenger: {{7}}
  >
  > Please arrive ahead of pickup time — Tripdly.

## 5. `client_booking_leg_end_reminder`
- **Recipient:** Customer (1 hour before trip leg ends)
- **Variables (8):** `{{1}}` Customer name, `{{2}}` Car name, `{{3}}` Leg start time, `{{4}}` Leg end time, `{{5}}` Pickup location, `{{6}}` Drop-off location, `{{7}}` Chauffeur name, `{{8}}` Booking ID
- **Body:**
  > Hi {{1}}, your Tripdly ride ({{2}}) ends in about 1 hour.
  >
  > Time: {{3}} - {{4}}
  > Pickup: {{5}}
  > Drop-off: {{6}}
  > Chauffeur: {{7}}
  > Booking ID: {{8}}
  >
  > Need more time? You can extend your booking in the Tripdly app or website.

## 6. `chauffeur_booking_leg_end_reminder`
- **Recipient:** Chauffeur (1 hour before trip leg ends)
- **Variables (7):** `{{1}}` Chauffeur name, `{{2}}` Car name, `{{3}}` Leg start time, `{{4}}` Leg end time, `{{5}}` Pickup location, `{{6}}` Drop-off location, `{{7}}` Customer name
- **Body:**
  > Hi {{1}}, your assigned Tripdly trip ({{2}}) is scheduled to end in about 1 hour.
  >
  > Time: {{3}} - {{4}}
  > Pickup: {{5}}
  > Drop-off: {{6}}
  > Passenger: {{7}}
  >
  > Please confirm trip completion in Tripdly when finished.

## 7. `booking_cancellation_client`
- **Recipient:** Customer
- **Variables (8):** `{{1}}` Customer name, `{{2}}` Car name, `{{3}}` Total amount, `{{4}}` Cancellation reason, `{{5}}` Start date/time, `{{6}}` End date/time, `{{7}}` Pickup location, `{{8}}` Drop-off location
- **Body:**
  > Hi {{1}}, your Tripdly booking for {{2}} ({{3}}) has been cancelled.
  >
  > Reason: {{4}}
  > Start: {{5}}
  > End: {{6}}
  > Pickup: {{7}}
  > Drop-off: {{8}}
  >
  > Contact support@tripdly.com if you need assistance.

## 8. `booking_cancellation_fleet_owner`
- **Recipient:** Fleet Owner
- **Variables (9):** `{{1}}` Fleet owner name, `{{2}}` Car name, `{{3}}` Cancellation reason, `{{4}}` Customer name, `{{5}}` Start date/time, `{{6}}` End date/time, `{{7}}` Pickup location, `{{8}}` Drop-off location, `{{9}}` Total amount
- **Body:**
  > Hi {{1}}, a booking for your {{2}} has been cancelled.
  >
  > Reason: {{3}}
  > Passenger: {{4}}
  > Start: {{5}}
  > End: {{6}}
  > Pickup: {{7}}
  > Drop-off: {{8}}
  > Booking amount: {{9}}
  >
  > Open your Tripdly dashboard for details.

## 9. `fleet_owner_booking_notification`
- **Recipient:** Fleet Owner
- **Variables (9):** `{{1}}` Fleet owner name, `{{2}}` Car name, `{{3}}` Customer name, `{{4}}` Start date/time, `{{5}}` End date/time, `{{6}}` Pickup location, `{{7}}` Drop-off location, `{{8}}` Total amount, `{{9}}` Booking ID
- **Body:**
  > Hi {{1}}, you have a new confirmed Tripdly booking for {{2}}.
  >
  > Passenger: {{3}}
  > Start: {{4}}
  > End: {{5}}
  > Pickup: {{6}}
  > Drop-off: {{7}}
  > Total: {{8}}
  > Booking ID: {{9}}
  >
  > Open your Tripdly dashboard to manage this booking.

## 10. `booking_extension_confirmation`
- **Recipient:** Customer
- **Variables (6):** `{{1}}` Customer name, `{{2}}` Car name, `{{3}}` Leg date, `{{4}}` Extension hours label (e.g. `2 hours`), `{{5}}` Previous end time, `{{6}}` New end time
- **Body:**
  > Hi {{1}}, your Tripdly booking for {{2}} on {{3}} has been extended by {{4}} ({{5}} to {{6}}).
  >
  > Open the Tripdly app or website for your updated trip details.

## 11. `flight_operational_update`
- **Recipient:** Customer, Chauffeur, or Fleet Owner
- **Variables (8):** `{{1}}` Recipient name, `{{2}}` Flight number, `{{3}}` Booking reference, `{{4}}` Update title, `{{5}}` Update body, `{{6}}` Expected arrival, `{{7}}` Pickup activation time, `{{8}}` Arrival location
- **Body:**
  > Hi {{1}}, flight update for {{2}} (Booking {{3}}): {{4}}.
  >
  > {{5}}
  > Expected arrival: {{6}}
  > Pickup window: {{7}}
  > Arrival: {{8}}
  >
  > Check the Tripdly app for the latest trip updates.

## 12. `payout_succeeded`
- **Recipient:** Fleet Owner
- **Variables (3):** `{{1}}` Fleet owner name, `{{2}}` Formatted payout amount, `{{3}}` Booking reference
- **Body:**
  > Hi {{1}}, your Tripdly payout of {{2}} for booking {{3}} has been sent to your bank account.

## 13. `refund_succeeded`
- **Recipient:** Customer
- **Variables (3):** `{{1}}` Customer name, `{{2}}` Formatted refund amount, `{{3}}` Booking reference
- **Body:**
  > Hi {{1}}, your Tripdly refund of {{2}} for booking {{3}} has been processed.

---

## Required Fly.io Environment Variables
- **Secrets (`flyctl secrets set`):**
  - `META_WHATSAPP_ACCESS_TOKEN` — Permanent Meta System User token with `whatsapp_business_messaging` permission.
  - `META_WHATSAPP_APP_SECRET` — Meta App Secret (used to verify `X-Hub-Signature-256` on `POST /api/webhook/whatsapp`; required when `WHATSAPP_BOOKING_AGENT_ENABLED=true`).
  - `META_WHATSAPP_VERIFY_TOKEN` — Arbitrary random string matching the Verify Token in Meta Webhook configuration (`GET /api/webhook/whatsapp`; required when `WHATSAPP_BOOKING_AGENT_ENABLED=true`).
- **Config (`vars` / env):**
  - `META_WHATSAPP_PHONE_NUMBER_ID` — Digits-only Phone Number ID from Meta WhatsApp Manager (NOT the `+234...` phone number).
  - `WHATSAPP_BUSINESS_NUMBER` — Display E.164 WhatsApp number (e.g. `+234...`) used for post-payment `wa.me/` links back to the booking chat.
  - `WHATSAPP_SUPPORT_NUMBER` — Human Tripdly Support WhatsApp number (`+2349135003350`) used for tap-to-chat `wa.me/` links during agent handoff.
  - `META_WHATSAPP_TEMPLATE_LANGUAGE` — Optional, defaults to `en`.
  - `WHATSAPP_BOOKING_AGENT_ENABLED` — Optional, defaults to `false`.
- **Meta Webhook Callback URL:**
  - `https://api.tripdly.com/api/webhook/whatsapp` (subscribe to `messages`).
