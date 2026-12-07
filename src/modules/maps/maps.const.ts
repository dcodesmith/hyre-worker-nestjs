/**
 * Lagos airport coordinates (Murtala Muhammed International Airport)
 */
export const LAGOS_AIRPORT_COORDS = {
  latitude: 6.5774,
  longitude: 3.3212,
};

/**
 * Lagos State service bounds used to restrict Places suggestions and airport drop-offs
 * across the whole of Lagos State (Badagry in the west to Epe/Lekki Free Zone in the east).
 * Viewport corners follow Google Places rectangle format.
 */
export const LAGOS_VIEWPORT_BOUNDS = {
  low: {
    latitude: 6.23,
    longitude: 2.7,
  },
  high: {
    latitude: 6.7,
    longitude: 4.35,
  },
};

/**
 * Default fallback duration when API fails (3 hours)
 */
export const FALLBACK_DURATION_MINUTES = 180;

/**
 * Maximum allowed drive time for an AIRPORT_PICKUP drop-off within Lagos (3 hours)
 */
export const MAX_AIRPORT_PICKUP_DRIVE_TIME_MINUTES = FALLBACK_DURATION_MINUTES;
