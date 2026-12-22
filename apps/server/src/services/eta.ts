import { z } from "zod";

export const CITY_CENTERS: Readonly<Record<string, { lat: number; lng: number }>> = {
  bengaluru: { lat: 12.9716, lng: 77.5946 },
  mumbai: { lat: 19.076, lng: 72.8777 },
  delhi: { lat: 28.6139, lng: 77.209 },
  hyderabad: { lat: 17.385, lng: 78.4867 },
  chennai: { lat: 13.0827, lng: 80.2707 },
  pune: { lat: 18.5204, lng: 73.8567 },
  kolkata: { lat: 22.5726, lng: 88.3639 },
};

const etaInputSchema = z.object({
  city: z.string().min(1),
  restaurantLat: z.number().finite(),
  restaurantLng: z.number().finite(),
  userLat: z.number().finite().optional(),
  userLng: z.number().finite().optional(),
  basePrepMins: z.number().int().nonnegative(),
  itemPrepMins: z.number().int().nonnegative().default(0),
});

export type EtaInput = z.input<typeof etaInputSchema>;

const EARTH_RADIUS_KM = 6371;
const MAX_ETA_MINS = 240;

function toRadians(degrees: number): number {
  return (degrees * Math.PI) / 180;
}

export function haversineDistanceKm(
  from: { lat: number; lng: number },
  to: { lat: number; lng: number },
): number {
  const latDelta = toRadians(to.lat - from.lat);
  const lngDelta = toRadians(to.lng - from.lng);
  const a =
    Math.sin(latDelta / 2) ** 2 +
    Math.cos(toRadians(from.lat)) *
      Math.cos(toRadians(to.lat)) *
      Math.sin(lngDelta / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.sqrt(Math.min(1, a)));
}

export function calculateEtaMins(input: EtaInput): number {
  const parsed = etaInputSchema.parse(input);
  if ((parsed.userLat === undefined) !== (parsed.userLng === undefined)) {
    throw new Error("Provide both userLat and userLng, or neither.");
  }

  const cityCenter = CITY_CENTERS[parsed.city.trim().toLowerCase()];
  const origin =
    parsed.userLat !== undefined && parsed.userLng !== undefined
      ? { lat: parsed.userLat, lng: parsed.userLng }
      : cityCenter;
  if (!origin) {
    throw new Error(`No ETA coordinates are configured for city "${parsed.city}".`);
  }

  const distanceKm = haversineDistanceKm(origin, {
    lat: parsed.restaurantLat,
    lng: parsed.restaurantLng,
  });
  const etaMins =
    parsed.basePrepMins + parsed.itemPrepMins + Math.ceil(distanceKm * 4);
  return Math.max(12, Math.min(MAX_ETA_MINS, etaMins));
}
