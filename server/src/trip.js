// The delivery map's way and time. Free and offline: no routing service. The way on the map is
// a gentle arc from the branch to the door (drawn by the page); the time comes from the
// distance, a factor for streets not being straight, and city traffic speed.

import { HttpError } from './errors.js';

const EARTH_KM = 6371;
// Streets are longer than the straight line between two points (about a third, in Cairo).
const ROAD_FACTOR = 1.35;
// A delivery scooter in city traffic, km/h.
const SPEED_KMH = 20;
// Getting out of the branch and up to the door.
const HANDOFF_MIN = 4;
export const TRIP_MINUTES = { min: 6, max: 90 };
// Farther than this from the branch is a pin dropped by mistake (another city).
export const MAX_TRIP_KM = 60;

const rad = (d) => (d * Math.PI) / 180;

/** Great-circle distance in km between two { lat, lng }. */
export function distanceKm(a, b) {
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Expected minutes on the road from the branch to the door. */
export function tripMinutes(from, to) {
  const km = distanceKm(from, to) * ROAD_FACTOR;
  const minutes = Math.round((km / SPEED_KMH) * 60 + HANDOFF_MIN);
  return Math.max(TRIP_MINUTES.min, Math.min(TRIP_MINUTES.max, minutes));
}

/** { lat, lng } from a request body, or a 400 naming `field`. */
export function parsePoint(body, field = 'location') {
  const lat = Number(body?.lat);
  const lng = Number(body?.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180 || (lat === 0 && lng === 0)) {
    throw new HttpError(400, 'المكان ده مش مظبوط. حرّك الخريطة وحط الدبوس تاني', { field });
  }
  // Six decimals: about 10 cm, more than a door needs.
  return { lat: Math.round(lat * 1e6) / 1e6, lng: Math.round(lng * 1e6) / 1e6 };
}

const pointOf = (lat, lng) => (lat == null || lng == null ? null : { lat, lng });

/**
 * The delivery map of an order for its customer: where the branch is, where the door is, when
 * the driver left and how long the way takes. Null for an order that isn't a delivery.
 */
export function tripView(order, shop) {
  if ((order.order_type ?? 'pickup') !== 'delivery') return null;
  const from = pointOf(shop.lat, shop.lng);
  const to = pointOf(order.dest_lat, order.dest_lng);
  return {
    from,
    to,
    leftAt: order.status === 'out_for_delivery' ? order.out_at ?? null : null,
    minutes: from && to ? tripMinutes(from, to) : null,
    // The page asks for the door while the order is open, on its way too (a customer who never
    // saved it still gets the map; the cashier's link to it updates at once).
    canSet: ['preparing', 'ready', 'out_for_delivery'].includes(order.status),
  };
}
