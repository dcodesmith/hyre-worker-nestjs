import { LAGOS_VIEWPORT_BOUNDS } from "./maps.const";
import type { LatLng } from "./maps.interface";

/**
 * Simplified Lagos State boundary polygon tracing the state's actual borders
 * (Seme/Badagry western panhandle through Alimosho/Ojodu/Ikorodu/Epe/Ode-Omi
 * and the Atlantic coastline). Used for service-area enforcement separately
 * from the rectangular Google Places viewport.
 */
export const LAGOS_STATE_BOUNDARY_POLYGON: ReadonlyArray<LatLng> = [
  { latitude: 6.23, longitude: 2.7 },
  { latitude: 6.46, longitude: 2.7 },
  { latitude: 6.51, longitude: 2.95 },
  { latitude: 6.56, longitude: 3.12 },
  { latitude: 6.69, longitude: 3.24 },
  { latitude: 6.67, longitude: 3.38 },
  { latitude: 6.7, longitude: 3.55 },
  { latitude: 6.67, longitude: 3.85 },
  { latitude: 6.64, longitude: 4.08 },
  { latitude: 6.5, longitude: 4.35 },
  { latitude: 6.23, longitude: 4.35 },
];

const POINT_ON_EDGE_EPSILON = 1e-9;

function isPointOnSegment(point: LatLng, a: LatLng, b: LatLng): boolean {
  const cross =
    (point.latitude - a.latitude) * (b.longitude - a.longitude) -
    (point.longitude - a.longitude) * (b.latitude - a.latitude);
  if (Math.abs(cross) > POINT_ON_EDGE_EPSILON) {
    return false;
  }

  const minLat = Math.min(a.latitude, b.latitude) - POINT_ON_EDGE_EPSILON;
  const maxLat = Math.max(a.latitude, b.latitude) + POINT_ON_EDGE_EPSILON;
  const minLng = Math.min(a.longitude, b.longitude) - POINT_ON_EDGE_EPSILON;
  const maxLng = Math.max(a.longitude, b.longitude) + POINT_ON_EDGE_EPSILON;

  return (
    point.latitude >= minLat &&
    point.latitude <= maxLat &&
    point.longitude >= minLng &&
    point.longitude <= maxLng
  );
}

/**
 * Checks whether coordinates fall within Lagos State's service-area polygon.
 */
export function isWithinLagosStateBoundary(coords: LatLng): boolean {
  if (
    coords.latitude < LAGOS_VIEWPORT_BOUNDS.low.latitude ||
    coords.latitude > LAGOS_VIEWPORT_BOUNDS.high.latitude ||
    coords.longitude < LAGOS_VIEWPORT_BOUNDS.low.longitude ||
    coords.longitude > LAGOS_VIEWPORT_BOUNDS.high.longitude
  ) {
    return false;
  }

  let inside = false;
  const vertices = LAGOS_STATE_BOUNDARY_POLYGON;

  for (let i = 0, j = vertices.length - 1; i < vertices.length; j = i++) {
    const a = vertices[i];
    const b = vertices[j];

    if (isPointOnSegment(coords, a, b)) {
      return true;
    }

    const intersects =
      a.latitude > coords.latitude !== b.latitude > coords.latitude &&
      coords.longitude <
        ((b.longitude - a.longitude) * (coords.latitude - a.latitude)) / (b.latitude - a.latitude) +
          a.longitude;

    if (intersects) {
      inside = !inside;
    }
  }

  return inside;
}
