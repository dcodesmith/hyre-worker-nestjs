import { BookingStatus } from "@prisma/client";
import { z } from "zod";

export const MAX_FLEET_BOOKING_SEARCH_LENGTH = 100;

export const fleetOwnerBookingsQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    q: z
      .string()
      .trim()
      .max(MAX_FLEET_BOOKING_SEARCH_LENGTH)
      .optional()
      .transform((value) => (value && value.length > 0 ? value : undefined)),
    status: z.enum(BookingStatus).optional(),
    from: z.coerce.date().optional(),
    to: z.coerce.date().optional(),
  })
  .refine(({ from, to }) => !from || !to || from <= to, {
    message: "from date must be before or equal to to date",
    path: ["from"],
  });

export type FleetOwnerBookingsQueryDto = z.infer<typeof fleetOwnerBookingsQuerySchema>;
