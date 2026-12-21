// Where a region's server probably is. The in-game list can show pings below 20 ms; when the
// game's own reading is below the physics minimum for the assumed city, the server must be
// closer than that city, so we show the engine's likelyCity text (e.g. "Within about 1,400 km
// (UAE/Oman or Pakistan)") instead of "Riyadh".
import type { RegionPing } from './types';
import { DATA_CENTERS, REGIONS, distanceKm } from './config';

export interface RegionPlace {
  text: string;
  /** Game reading is below the physics minimum for the assumed city. */
  closer: boolean;
  assumedCity: string;
}

export const NEAR_SERVER_NOTE = 'Under 20 ms means the server is very close to you — usually UAE/Oman or inside Pakistan.';

/** Region-specific explainer from shared/config/regions.json, or the generic one. */
export function lowPingNote(regionId: string): string {
  return REGIONS.find((x) => x.id === regionId)?.lowPingNote ?? NEAR_SERVER_NOTE;
}

export function withinKm(gameMs: number): string {
  // ~100 km of fibre per ms of round trip; round to the nearest 100 km.
  return `Within about ${(Math.max(1, Math.round(gameMs)) * 100).toLocaleString('en-US')} km`;
}

export function regionPlace(r: RegionPing, inPakistan = true): RegionPlace {
  const cfg = REGIONS.find((x) => x.id === r.regionId);
  // The physics minimum is measured to the region's reference point; name the nearest data-center city.
  const ref = cfg ? [...DATA_CENTERS].sort((a, b) => distanceKm(a, cfg) - distanceKm(b, cfg))[0] : undefined;
  const assumedCity = ref?.city ?? r.name;
  const closer = r.gameMs != null && r.physicsMinMs != null && r.gameMs < r.physicsMinMs;
  if (!closer) return { text: r.likelyCity ?? assumedCity, closer: false, assumedCity };
  // Prefer the engine's adjusted text; fall back to our own if it still names the assumed city.
  const engineAdjusted = !!r.likelyCity && !REGIONS.some((x) => x.likelyCity === r.likelyCity);
  const text = engineAdjusted ? r.likelyCity! : `${withinKm(r.gameMs!)}${inPakistan ? ' (UAE/Oman or Pakistan)' : ''}`;
  return { text, closer: true, assumedCity };
}
